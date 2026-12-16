import type {
  HubService,
  MemoFactRecord,
  MemoKind,
  MemoPlanRecord,
  MemoPlanRule,
  MemoPlanScheduleKind,
  MemoRecord,
  MemoStatus,
  MemoTimeMode,
  SessionPrincipalRole,
  SessionVaultTier,
  TargetDirectoryEntry,
  TargetDirectoryQuery,
  ToolExecutionContext,
  TrustLevel,
} from '@local/dsh-hub/contracts';
import type { MemoEngine } from './scheduler.js';
import { canonicalizeWechatRoomKey, isBareWechatChatId } from './store.js';

export type { ToolExecutionContext };

export interface MemoTargetBinding {
  chatId: string;
  roomKey: string;
  notifyWechatChatId: string;
  targetSessionId: string | null;
  title?: string | null;
}

export interface MemoTargetResolution {
  status: 'matched' | 'not_found' | 'ambiguous';
  target?: MemoTargetBinding;
  candidates?: Array<{ chatId: string; roomKey: string; title?: string | null }>;
  detail?: string;
}

export type MemoTargetResolver = (query: {
  roomKey?: string | null;
  targetChatId?: string | null;
  notifyWechatChatId?: string | null;
  targetSessionId?: string | null;
  targetName?: string | null;
}) => MemoTargetResolution;

export class MemoAuthorizationError extends Error {
  readonly code = 'MEMO_FORBIDDEN';

  constructor(message: string) {
    super(message);
    this.name = 'MemoAuthorizationError';
  }
}

export type MemoTargetErrorCode =
  | 'MEMO_TARGET_INVALID'
  | 'MEMO_TARGET_NOT_FOUND'
  | 'MEMO_TARGET_AMBIGUOUS'
  | 'MEMO_TARGET_MISMATCH';

export class MemoTargetError extends Error {
  readonly code: MemoTargetErrorCode;
  readonly candidates?: Array<{ chatId: string; roomKey: string; title?: string | null }>;

  constructor(
    code: MemoTargetErrorCode,
    message: string,
    candidates?: Array<{ chatId: string; roomKey: string; title?: string | null }>,
  ) {
    super(message);
    this.name = 'MemoTargetError';
    this.code = code;
    this.candidates = candidates;
  }
}

export interface MemoToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  output?: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => Array<{ type: string; text: string }>;
  };
  execute: (args: Record<string, unknown>, exec?: ToolExecutionContext) => Promise<unknown>;
}

export interface MemoToolRegistrationOptions {
  when?: (context: { agent?: ToolExecutionContext['agent'] }) => boolean;
}

export interface ToolsRegistryLike {
  register?: (
    def: MemoToolDefinition,
    options?: MemoToolRegistrationOptions,
  ) => (() => void) | void;
}

export interface MemoToolsContext {
  get?: (name: string) => unknown;
  inject?: (deps: readonly string[], callback: (subCtx: MemoToolsContext) => void) => unknown;
  effect?: (callback: () => (() => void) | void) => unknown;
  hub?: HubService;
  watcher?: HubService;
  controllerId?: string;
  tools?: ToolsRegistryLike;
  wxarcTargetDirectory?: MemoTargetResolver;
}

interface ResolvedCallerAccess {
  sessionId: string;
  role: SessionPrincipalRole;
  tier: SessionVaultTier;
  trustLevel: TrustLevel;
  delegationDepth: number;
  boundChatId: string | null;
  currentRoomKey: string | null;
  boundThreadKey: string | null;
  canCrossRoom: boolean;
  adminId: string | null;
}

interface ResolvedAddTarget {
  roomKey: string;
  targetChatId: string | null;
  notifyWechatChatId: string | null;
  targetSessionId: string | null;
}

interface DirectoryLookupResult {
  status: 'matched' | 'not_found';
  target?: ResolvedAddTarget;
  hasDirectory: boolean;
}

const VALID_KINDS = new Set<MemoKind>(['time_nudge', 'news_followup', 'long_watch']);
const VALID_STATUSES = new Set<MemoStatus>(['active', 'fired', 'torn', 'completed', 'expired']);
const VALID_TIME_MODES = new Set<MemoTimeMode>(['exact', 'window']);
const VALID_PLAN_KINDS = new Set<MemoPlanScheduleKind>(['daily', 'weekly', 'interval']);
const VALID_PLAN_UPDATE_ACTIONS = new Set([
  'pause',
  'resume',
  'skip_next',
  'set_interval',
  'temporary_override',
  'reanchor',
  'cancel_series',
]);
const CANCEL_DENIED_DETAIL = 'Memo not found or not cancellable in current room';
const PLAN_NOT_FOUND_DETAIL = 'Memo or plan not found in current room';

function assertRootSessionCaller(exec?: ToolExecutionContext): {
  sessionId: string;
  delegationDepth: number;
  origin: string | undefined;
} {
  const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id.trim() : '';
  const header = exec?.agent?.session?.header;
  if (!sessionId) {
    throw new Error('watcher_memo_* tools require an active DSH root session context (exec.agent.id).');
  }
  const delegationDepth = Number(header?.delegationDepth ?? 0);
  const origin = header?.origin;
  if (delegationDepth > 0 || origin === 'subagent') {
    throw new MemoAuthorizationError('Subagents are not permitted to invoke watcher_memo_* tools.');
  }
  return { sessionId, delegationDepth, origin };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function asOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asOptionalNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function canonicalizeRoomKey(roomKey: string | null): string | null {
  if (!roomKey) return null;
  const trimmed = roomKey.trim();
  if (!trimmed) return null;
  return canonicalizeWechatRoomKey(trimmed);
}

function extractChatIdFromRoomKey(roomKey: string | null): string | null {
  if (!roomKey) return null;
  const trimmed = roomKey.trim();
  if (trimmed.startsWith('wechat:')) {
    const rest = trimmed.slice('wechat:'.length).trim();
    return rest || null;
  }
  if (trimmed.startsWith('wxarc:')) {
    const rest = trimmed.slice('wxarc:'.length).trim();
    return rest || null;
  }
  if (isBareWechatChatId(trimmed)) {
    return trimmed;
  }
  return null;
}

function isChatRoomKey(roomKey: string | null): boolean {
  if (!roomKey) return false;
  const trimmed = roomKey.trim();
  return (
    trimmed.startsWith('wechat:') ||
    trimmed.startsWith('wxarc:') ||
    trimmed.startsWith('dingtalk:') ||
    isBareWechatChatId(trimmed)
  );
}

function resolveHubService(ctx: MemoToolsContext, engine: MemoEngine): HubService {
  const fromGet =
    typeof ctx.get === 'function'
      ? ((ctx.get('hub') ?? ctx.get('watcher')) as HubService | undefined)
      : undefined;
  return fromGet ?? ctx.hub ?? ctx.watcher ?? engine.hub;
}

async function resolveOwnerControllerId(
  ctx: MemoToolsContext,
  hub: HubService,
  engine: MemoEngine,
): Promise<string | null> {
  try {
    const transport = hub.getWechatTransport?.();
    if (transport && typeof transport.status === 'function') {
      const status = await transport.status();
      const fromTransport = asOptionalString(status?.controllerId);
      if (fromTransport) return fromTransport;
    }
  } catch {
  }
  const fromConfig = asOptionalString(engine.config.defaultNotifyWechatChatId);
  if (fromConfig) return fromConfig;
  const fromCtx =
    asOptionalString(typeof ctx.get === 'function' ? ctx.get('controllerId') : undefined) ??
    asOptionalString(ctx.controllerId);
  return fromCtx;
}

function resolveTargetDirectory(ctx: MemoToolsContext): MemoTargetResolver | null {
  try {
    const resolver =
      (typeof ctx.get === 'function'
        ? (ctx.get('wxarcTargetDirectory') as MemoTargetResolver | undefined)
        : undefined) ?? ctx.wxarcTargetDirectory;
    if (typeof resolver === 'function') {
      return resolver;
    }
  } catch {
  }
  return null;
}

function resolveCallerAccess(
  _ctx: MemoToolsContext,
  hub: HubService,
  exec?: ToolExecutionContext,
): ResolvedCallerAccess {
  const { sessionId } = assertRootSessionCaller(exec);

  if (typeof hub.resolveSessionPrincipal === 'function') {
    const hubPrincipal = hub.resolveSessionPrincipal(exec);
    if (hubPrincipal.isSubagent || hubPrincipal.delegationDepth > 0) {
      throw new MemoAuthorizationError('Subagents are not permitted to invoke watcher_memo_* tools.');
    }
    const boundRoomKey = canonicalizeRoomKey(asOptionalString(hubPrincipal.boundRoomKey));
    const boundThreadKey = canonicalizeRoomKey(asOptionalString(hubPrincipal.boundThreadKey));
    const currentRoomKey = boundRoomKey ?? boundThreadKey;
    const boundChatId = extractChatIdFromRoomKey(currentRoomKey);
    const canCrossRoom = Boolean(
      hubPrincipal.tier === 3 &&
        (hubPrincipal.role === 'owner_session' || hubPrincipal.role === 'interactive') &&
        hubPrincipal.delegationDepth === 0 &&
        !hubPrincipal.isSubagent,
    );
    return {
      sessionId,
      role: hubPrincipal.role,
      tier: hubPrincipal.tier,
      trustLevel: hubPrincipal.trustLevel,
      delegationDepth: hubPrincipal.delegationDepth,
      boundChatId,
      currentRoomKey,
      boundThreadKey,
      canCrossRoom,
      adminId: hubPrincipal.role === 'owner_session' ? boundChatId : null,
    };
  }

  return {
    sessionId,
    role: 'unknown',
    tier: 0,
    trustLevel: 'untrusted',
    delegationDepth: 0,
    boundChatId: null,
    currentRoomKey: null,
    boundThreadKey: null,
    canCrossRoom: false,
    adminId: null,
  };
}

function assertConsistentWechatTargets(
  roomKey: string | null,
  targetChatId: string | null,
  notifyWechatChatId: string | null,
): void {
  const roomChatId = extractChatIdFromRoomKey(roomKey);
  if (roomChatId && targetChatId && roomChatId !== targetChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'roomKey and targetChatId refer to different chats.',
    );
  }
  if (roomChatId && notifyWechatChatId && roomChatId !== notifyWechatChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'roomKey and notifyWechatChatId refer to different chats.',
    );
  }
  if (targetChatId && notifyWechatChatId && targetChatId !== notifyWechatChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'targetChatId and notifyWechatChatId refer to different chats.',
    );
  }
}

function mapHubCandidates(
  candidates?: TargetDirectoryEntry[],
): Array<{ chatId: string; roomKey: string; title?: string | null }> | undefined {
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
  return candidates.map((entry) => ({
    chatId: asOptionalString(entry.chatId) ?? asOptionalString(entry.targetId) ?? entry.roomKey,
    roomKey: entry.roomKey,
    title: entry.title ?? null,
  }));
}

function validateHubTargetEntry(
  entry: TargetDirectoryEntry,
  query: {
    roomKey: string | null;
    targetChatId: string | null;
    notifyWechatChatId: string | null;
    targetSessionId: string | null;
    targetName: string | null;
  },
): ResolvedAddTarget {
  const roomKey = asOptionalString(entry.roomKey);
  if (!roomKey) {
    throw new MemoTargetError(
      'MEMO_TARGET_INVALID',
      'Resolved target is missing required roomKey.',
    );
  }
  const roomChatId = extractChatIdFromRoomKey(roomKey);
  const isWechat = Boolean(roomChatId) || entry.source === 'wechat' || entry.source === 'wxarc';
  const chatId =
    asOptionalString(entry.chatId) ??
    roomChatId ??
    (isWechat ? asOptionalString(entry.targetId) : null);
  const notifyWechatChatId =
    asOptionalString(entry.notifyWechatChatId) ?? (isWechat ? chatId : null);
  const targetSessionId = asOptionalString(entry.targetSessionId);

  if (isWechat) {
    if (!chatId || !notifyWechatChatId) {
      throw new MemoTargetError(
        'MEMO_TARGET_INVALID',
        'Resolved WeChat target is missing required chatId or notifyWechatChatId.',
      );
    }
    if ((roomChatId && roomChatId !== chatId) || notifyWechatChatId !== chatId) {
      throw new MemoTargetError(
        'MEMO_TARGET_MISMATCH',
        'Resolved target binding is internally inconsistent.',
      );
    }
  }

  if (query.roomKey && query.roomKey !== roomKey) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested roomKey does not match resolved target.',
    );
  }
  if (query.targetChatId && query.targetChatId !== chatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested targetChatId does not match resolved target.',
    );
  }
  if (query.notifyWechatChatId && query.notifyWechatChatId !== notifyWechatChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested notifyWechatChatId does not match resolved target.',
    );
  }
  if (query.targetSessionId && targetSessionId && query.targetSessionId !== targetSessionId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested targetSessionId does not match resolved target.',
    );
  }

  return {
    roomKey,
    targetChatId: chatId,
    notifyWechatChatId,
    targetSessionId,
  };
}

function resolveVerifiedDirectoryTarget(
  resolver: MemoTargetResolver,
  query: {
    roomKey: string | null;
    targetChatId: string | null;
    notifyWechatChatId: string | null;
    targetSessionId: string | null;
    targetName: string | null;
  },
): MemoTargetBinding {
  const resolution = resolver(query);
  if (!resolution || resolution.status === 'not_found') {
    throw new MemoTargetError(
      'MEMO_TARGET_NOT_FOUND',
      resolution?.detail || 'Target room not found in target directory.',
    );
  }
  if (resolution.status === 'ambiguous') {
    throw new MemoTargetError(
      'MEMO_TARGET_AMBIGUOUS',
      resolution.detail || 'Target room is ambiguous; specify an exact room.',
      resolution.candidates,
    );
  }
  if (resolution.status !== 'matched' || !resolution.target) {
    throw new MemoTargetError(
      'MEMO_TARGET_INVALID',
      'Target directory did not return a valid room binding.',
    );
  }

  const chatId = asOptionalString(resolution.target.chatId);
  const roomKey = asOptionalString(resolution.target.roomKey);
  const notifyWechatChatId = asOptionalString(resolution.target.notifyWechatChatId);
  const targetSessionId = asOptionalString(resolution.target.targetSessionId);

  if (!chatId || !roomKey || !notifyWechatChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_INVALID',
      'Resolved target is missing required chatId, roomKey, or notifyWechatChatId.',
    );
  }
  if (roomKey !== `wechat:${chatId}` || notifyWechatChatId !== chatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Resolved target binding is internally inconsistent.',
    );
  }
  if (query.roomKey && query.roomKey !== roomKey) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested roomKey does not match resolved target.',
    );
  }
  if (query.targetChatId && query.targetChatId !== chatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested targetChatId does not match resolved target.',
    );
  }
  if (query.notifyWechatChatId && query.notifyWechatChatId !== notifyWechatChatId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested notifyWechatChatId does not match resolved target.',
    );
  }
  if (query.targetSessionId && targetSessionId && query.targetSessionId !== targetSessionId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Requested targetSessionId does not match resolved target.',
    );
  }

  return {
    chatId,
    roomKey,
    notifyWechatChatId,
    targetSessionId,
    title: resolution.target.title ?? null,
  };
}

async function resolveDirectoryTarget(
  ctx: MemoToolsContext,
  hub: HubService,
  query: {
    roomKey: string | null;
    targetChatId: string | null;
    notifyWechatChatId: string | null;
    targetSessionId: string | null;
    targetName: string | null;
  },
): Promise<DirectoryLookupResult> {
  let hubHasDirectory = false;

  if (typeof hub.resolveTarget === 'function') {
    const hubQuery: TargetDirectoryQuery = {
      query: query.targetName ?? query.roomKey ?? query.targetChatId ?? undefined,
      roomKey: query.roomKey,
      targetChatId: query.targetChatId,
      notifyWechatChatId: query.notifyWechatChatId,
      targetSessionId: query.targetSessionId,
      targetName: query.targetName,
    };
    const hubRes = await hub.resolveTarget(hubQuery);
    if (hubRes?.status === 'matched' && hubRes.target) {
      return {
        status: 'matched',
        target: validateHubTargetEntry(hubRes.target, query),
        hasDirectory: true,
      };
    }
    if (hubRes?.status === 'ambiguous') {
      throw new MemoTargetError(
        'MEMO_TARGET_AMBIGUOUS',
        hubRes.detail || 'Target room is ambiguous; specify an exact room.',
        mapHubCandidates(hubRes.candidates),
      );
    }
    if (typeof hub.listTargets === 'function') {
      try {
        const probe = await hub.listTargets({ limit: 1 });
        hubHasDirectory = Array.isArray(probe) && probe.length > 0;
      } catch {
        hubHasDirectory = true;
      }
    } else {
      hubHasDirectory = true;
    }
  }

  const legacyResolver = resolveTargetDirectory(ctx);
  if (legacyResolver) {
    const resolved = resolveVerifiedDirectoryTarget(legacyResolver, query);
    return {
      status: 'matched',
      target: {
        roomKey: resolved.roomKey,
        targetChatId: resolved.chatId,
        notifyWechatChatId: resolved.notifyWechatChatId,
        targetSessionId: resolved.targetSessionId,
      },
      hasDirectory: true,
    };
  }

  return { status: 'not_found', hasDirectory: hubHasDirectory };
}

async function resolveAddTarget(
  ctx: MemoToolsContext,
  hub: HubService,
  engine: MemoEngine,
  access: ResolvedCallerAccess,
  args: Record<string, unknown>,
): Promise<ResolvedAddTarget> {
  const reqRoomKey = canonicalizeRoomKey(asOptionalString(args.roomKey));
  const reqTargetChatId = asOptionalString(args.targetChatId);
  const reqNotifyChatId = asOptionalString(args.notifyWechatChatId);
  const reqTargetSessionId = asOptionalString(args.targetSessionId);
  const reqTargetName = asOptionalString(args.targetName);

  assertConsistentWechatTargets(reqRoomKey, reqTargetChatId, reqNotifyChatId);

  if (access.role === 'unknown') {
    throw new MemoAuthorizationError('Unknown or unauthorized session cannot create memos.');
  }

  if (access.role === 'worker') {
    if (access.trustLevel === 'untrusted') {
      throw new MemoAuthorizationError('Untrusted worker sessions are not permitted to create memos.');
    }
    const boundRoom = access.boundThreadKey ?? access.currentRoomKey;
    if (!boundRoom) {
      throw new MemoAuthorizationError('Worker session has no bound room and cannot create memos.');
    }
    if (reqTargetName !== null) {
      throw new MemoAuthorizationError('Worker sessions cannot perform cross-room target lookup.');
    }
    if (reqRoomKey !== null && reqRoomKey !== boundRoom) {
      throw new MemoAuthorizationError('Worker sessions can only create memos for their bound room.');
    }
    const boundChatId = extractChatIdFromRoomKey(boundRoom);
    if (reqTargetChatId !== null && reqTargetChatId !== boundChatId) {
      throw new MemoAuthorizationError('Worker sessions cannot override targetChatId for another room.');
    }
    if (reqTargetSessionId !== null && reqTargetSessionId !== access.sessionId) {
      throw new MemoAuthorizationError('Worker sessions cannot override targetSessionId.');
    }
    if (reqNotifyChatId !== null) {
      if (reqNotifyChatId.endsWith('@chatroom')) {
        throw new MemoAuthorizationError('Worker sessions cannot notify arbitrary group chats.');
      }
      const controllerId = await resolveOwnerControllerId(ctx, hub, engine);
      if (!controllerId || reqNotifyChatId !== controllerId) {
        throw new MemoAuthorizationError(
          'Worker notifyWechatChatId must be empty or match the verified owner controllerId.',
        );
      }
    }
    return {
      roomKey: boundRoom,
      targetChatId: boundChatId,
      notifyWechatChatId: reqNotifyChatId,
      targetSessionId: access.sessionId,
    };
  }

  if (access.role === 'external_chat' || !access.canCrossRoom) {
    if (reqTargetName !== null) {
      throw new MemoAuthorizationError(
        'Cross-room target lookup requires a verified tier-3 owner session.',
      );
    }
    if (!access.currentRoomKey) {
      throw new MemoAuthorizationError(
        'Unauthorized session without a bound room cannot create memos.',
      );
    }
    if (reqRoomKey !== null && reqRoomKey !== access.currentRoomKey) {
      throw new MemoAuthorizationError('Cannot create memos for another room.');
    }
    if (reqTargetChatId !== null && reqTargetChatId !== access.boundChatId) {
      throw new MemoAuthorizationError('Cannot override targetChatId for another room.');
    }
    if (reqNotifyChatId !== null && reqNotifyChatId !== access.boundChatId) {
      throw new MemoAuthorizationError('Cannot override notifyWechatChatId for another room.');
    }
    if (reqTargetSessionId !== null && reqTargetSessionId !== access.sessionId) {
      throw new MemoAuthorizationError('Cannot override targetSessionId for another session.');
    }
    return {
      roomKey: access.currentRoomKey,
      targetChatId: access.boundChatId,
      notifyWechatChatId: null,
      targetSessionId: access.sessionId,
    };
  }

  const hasExplicitTarget = Boolean(
    reqRoomKey || reqTargetChatId || reqNotifyChatId || reqTargetSessionId || reqTargetName,
  );
  const targetsCurrentAdminDm =
    !reqTargetName &&
    access.currentRoomKey !== null &&
    (!reqRoomKey || reqRoomKey === access.currentRoomKey) &&
    (!reqTargetChatId || reqTargetChatId === access.boundChatId) &&
    (!reqNotifyChatId || reqNotifyChatId === access.boundChatId) &&
    (!reqTargetSessionId || reqTargetSessionId === access.sessionId);

  if (!hasExplicitTarget || targetsCurrentAdminDm) {
    const fallbackRoom =
      access.currentRoomKey ??
      (access.boundChatId ? `wechat:${access.boundChatId}` : `session:${access.sessionId}`);
    return {
      roomKey: fallbackRoom,
      targetChatId: access.boundChatId,
      notifyWechatChatId: null,
      targetSessionId: access.sessionId,
    };
  }

  if (reqNotifyChatId && !reqRoomKey && !reqTargetChatId && !reqTargetName) {
    throw new MemoTargetError('MEMO_TARGET_INVALID', 'Specify the primary room for a secondary notification.');
  }
  const secondary = reqRoomKey && !extractChatIdFromRoomKey(reqRoomKey) && !reqTargetChatId ? reqNotifyChatId : null;
  if (secondary && (secondary.endsWith('@chatroom') || secondary !== await resolveOwnerControllerId(ctx, hub, engine))) {
    throw new MemoAuthorizationError('Secondary WeChat notification requires the verified owner DM.');
  }
  const lookup = await resolveDirectoryTarget(ctx, hub, {
    roomKey: reqRoomKey,
    targetChatId: reqTargetChatId,
    notifyWechatChatId: null,
    targetSessionId: reqTargetSessionId,
    targetName: reqTargetName,
  });

  if (lookup.status === 'matched' && lookup.target) {
    const resolved = lookup.target;
    if (reqNotifyChatId && !secondary && reqNotifyChatId !== resolved.targetChatId) {
      throw new MemoTargetError('MEMO_TARGET_MISMATCH', 'Secondary notification cannot change the primary target.');
    }
    const boundSessionId = resolved.targetSessionId ?? reqTargetSessionId ?? null;
    if (
      resolved.roomKey !== access.currentRoomKey &&
      boundSessionId !== null &&
      boundSessionId === access.sessionId
    ) {
      throw new MemoTargetError(
        'MEMO_TARGET_MISMATCH',
        'Cross-room memo targetSessionId cannot reuse admin DM session.',
      );
    }
    return {
      roomKey: resolved.roomKey,
      targetChatId: resolved.targetChatId,
      notifyWechatChatId: secondary,
      targetSessionId: boundSessionId,
    };
  }

  if (lookup.hasDirectory) {
    if (
      reqTargetName !== null ||
      reqTargetChatId !== null ||
      isChatRoomKey(reqRoomKey) ||
      !reqRoomKey
    ) {
      throw new MemoTargetError(
        'MEMO_TARGET_NOT_FOUND',
        'Target room not found in target directory.',
      );
    }
    if (reqTargetSessionId !== null && reqTargetSessionId === access.sessionId) {
      throw new MemoTargetError(
        'MEMO_TARGET_MISMATCH',
        'Cross-room memo targetSessionId cannot reuse admin DM session.',
      );
    }
    return {
      roomKey: reqRoomKey,
      targetChatId: null,
      notifyWechatChatId: reqNotifyChatId,
      targetSessionId: reqTargetSessionId ?? null,
    };
  }

  if (reqTargetName !== null) {
    throw new MemoTargetError(
      'MEMO_TARGET_INVALID',
      'Cannot resolve targetName without a target directory service.',
    );
  }
  if (!reqRoomKey) {
    throw new MemoTargetError(
      'MEMO_TARGET_INVALID',
      'Cross-room memo requires an explicit verified roomKey.',
    );
  }
  if (reqTargetSessionId !== null && reqTargetSessionId === access.sessionId) {
    throw new MemoTargetError(
      'MEMO_TARGET_MISMATCH',
      'Cross-room memo targetSessionId cannot reuse admin DM session.',
    );
  }

  const roomChatId = extractChatIdFromRoomKey(reqRoomKey);
  if (roomChatId) {
    return {
      roomKey: reqRoomKey,
      targetChatId: reqTargetChatId ?? roomChatId,
      notifyWechatChatId: null,
      targetSessionId: reqTargetSessionId ?? null,
    };
  }

  return {
    roomKey: reqRoomKey,
    targetChatId: reqTargetChatId,
    notifyWechatChatId: reqNotifyChatId,
    targetSessionId: reqTargetSessionId ?? null,
  };
}

function parseRecurrenceArg(raw: unknown): {
  scheduleKind: MemoPlanScheduleKind;
  timeMode?: MemoTimeMode;
  timezone?: string;
  rule: MemoPlanRule;
} | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('recurrence must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const scheduleKind = String(obj.kind ?? obj.scheduleKind ?? '').trim() as MemoPlanScheduleKind;
  if (!VALID_PLAN_KINDS.has(scheduleKind)) {
    throw new TypeError(`Unsupported recurrence kind: ${String(obj.kind ?? obj.scheduleKind)}`);
  }
  const rawTimeMode = asOptionalString(obj.timeMode) as MemoTimeMode | null;
  if (rawTimeMode && !VALID_TIME_MODES.has(rawTimeMode)) {
    throw new TypeError(`Unsupported recurrence timeMode: ${rawTimeMode}`);
  }
  const timezone = asOptionalString(obj.timezone) ?? undefined;
  const rule: MemoPlanRule = {};
  const targetLocal = asOptionalString(obj.targetLocal ?? obj.time);
  if (targetLocal) {
    rule.targetLocal = targetLocal;
    rule.time = targetLocal;
  }
  const windowStartLocal = asOptionalString(obj.windowStartLocal ?? obj.windowStartTime);
  if (windowStartLocal) {
    rule.windowStartLocal = windowStartLocal;
    rule.windowStartTime = windowStartLocal;
  }
  const windowEndLocal = asOptionalString(obj.windowEndLocal ?? obj.windowEndTime);
  if (windowEndLocal) {
    rule.windowEndLocal = windowEndLocal;
    rule.windowEndTime = windowEndLocal;
  }
  if (Array.isArray(obj.weekdays)) {
    rule.weekdays = obj.weekdays.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  }
  const everyMinutes = asOptionalNumber(obj.everyMinutes ?? obj.intervalMinutes);
  if (everyMinutes !== null) {
    rule.everyMinutes = everyMinutes;
    rule.intervalMinutes = everyMinutes;
  }
  const activeStartLocal = asOptionalString(obj.activeStartLocal ?? obj.activeStartTime);
  if (activeStartLocal) {
    rule.activeStartLocal = activeStartLocal;
    rule.activeStartTime = activeStartLocal;
  }
  const activeEndLocal = asOptionalString(obj.activeEndLocal ?? obj.activeEndTime);
  if (activeEndLocal) {
    rule.activeEndLocal = activeEndLocal;
    rule.activeEndTime = activeEndLocal;
  }
  if (typeof obj.skipIfDone === 'boolean') {
    rule.skipIfDone = obj.skipIfDone;
  }
  const graceMinutes = asOptionalNumber(obj.graceMinutes);
  if (graceMinutes !== null) {
    rule.graceMinutes = graceMinutes;
  }
  const maxUnanswered = asOptionalNumber(obj.maxUnanswered ?? obj.maxUnansweredStreak);
  if (maxUnanswered !== null) {
    rule.maxUnanswered = maxUnanswered;
    rule.maxUnansweredStreak = maxUnanswered;
  }
  const backoffMaxMinutes = asOptionalNumber(obj.backoffMaxMinutes ?? obj.maxIntervalMinutes);
  if (backoffMaxMinutes !== null) {
    rule.backoffMaxMinutes = backoffMaxMinutes;
    rule.maxIntervalMinutes = backoffMaxMinutes;
  }
  const untilAt = asOptionalString(obj.untilAt);
  if (untilAt) {
    rule.untilAt = untilAt;
  }
  if (obj.maxOccurrences !== undefined && obj.maxOccurrences !== null) {
    const maxOccurrences = Number(obj.maxOccurrences);
    if (!Number.isInteger(maxOccurrences) || maxOccurrences < 1) {
      throw new RangeError('recurrence.maxOccurrences must be a positive integer');
    }
    rule.maxOccurrences = maxOccurrences;
  }
  return {
    scheduleKind,
    timeMode: rawTimeMode ?? undefined,
    timezone,
    rule,
  };
}

function resolveMutationScope(
  access: ResolvedCallerAccess,
  reqRoomKey: string | null,
): { allowCrossRoom: boolean; roomKey: string | null } | null {
  if (access.canCrossRoom) {
    return { allowCrossRoom: true, roomKey: reqRoomKey };
  }
  if (
    access.role === 'unknown' ||
    (access.role === 'worker' && access.trustLevel === 'untrusted')
  ) {
    return null;
  }
  const boundRoom =
    access.role === 'worker'
      ? (access.boundThreadKey ?? access.currentRoomKey)
      : access.currentRoomKey;
  if (!boundRoom) return null;
  if (reqRoomKey !== null && reqRoomKey !== boundRoom) return null;
  return { allowCrossRoom: false, roomKey: boundRoom };
}

export function registerMemoTools(
  ctx: MemoToolsContext,
  engine: MemoEngine,
): Array<() => void> {
  const tools =
    (typeof ctx.get === 'function'
      ? (ctx.get('tools') as ToolsRegistryLike | undefined)
      : undefined) ?? ctx.tools;
  if (!tools?.register) return [];
  const hub = resolveHubService(ctx, engine);

  const addSchema = {
    type: 'object',
    required: ['kind', 'basis'],
    properties: {
      kind: {
        type: 'string',
        enum: ['time_nudge', 'news_followup', 'long_watch'],
        description: 'Memo mode: time_nudge (scheduled reminder), news_followup, or long_watch',
      },
      intent: {
        type: 'string',
        enum: ['explicit', 'ambient'],
        description: 'Explicit for user-requested reminders or watches, ambient for unsolicited follow-ups',
      },
      timeMode: {
        type: 'string',
        enum: ['exact', 'window'],
        description: 'Timing mode for time_nudge: exact (fire at targetAt with no drift) or window (randomized inside windowStart..windowEnd)',
      },
      targetAt: {
        type: 'string',
        description: 'ISO timestamp for exact-time reminders (timeMode="exact")',
      },
      graceMinutes: {
        type: 'integer',
        description: 'Optional grace deadline in minutes after targetAt/fire time (default 15)',
      },
      recurrence: {
        type: 'object',
        description: 'Optional recurring plan schedule (daily, weekly, or interval) for time_nudge reminders',
        properties: {
          kind: {
            type: 'string',
            enum: ['daily', 'weekly', 'interval'],
            description: 'Recurrence kind: daily, weekly, or interval',
          },
          timeMode: {
            type: 'string',
            enum: ['exact', 'window'],
            description: 'Exact HH:MM or randomized window for daily/weekly plans',
          },
          timezone: {
            type: 'string',
            description: 'IANA timezone (default Asia/Shanghai)',
          },
          targetLocal: {
            type: 'string',
            description: 'Local HH:MM time for exact daily/weekly plans (e.g. "08:30")',
          },
          windowStartLocal: {
            type: 'string',
            description: 'Local HH:MM window start for window daily/weekly plans',
          },
          windowEndLocal: {
            type: 'string',
            description: 'Local HH:MM window end for window daily/weekly plans',
          },
          weekdays: {
            type: 'array',
            items: { type: 'integer' },
            description: 'ISO weekdays for weekly plans (1=Mon .. 7=Sun)',
          },
          everyMinutes: {
            type: 'integer',
            description: 'Interval minutes for interval plans (clamped 15-720)',
          },
          activeStartLocal: {
            type: 'string',
            description: 'Active window start HH:MM for interval plans (default "09:00")',
          },
          activeEndLocal: {
            type: 'string',
            description: 'Active window end HH:MM for interval plans (default "21:30")',
          },
          skipIfDone: {
            type: 'boolean',
            description: 'Skip firing when done fact already recorded today (default true)',
          },
          graceMinutes: {
            type: 'integer',
            description: 'Grace window in minutes (default 15)',
          },
          maxUnanswered: {
            type: 'integer',
            description: 'Consecutive unanswered reminders before backoff (default 2)',
          },
          backoffMaxMinutes: {
            type: 'integer',
            description: 'Maximum backoff interval in minutes (default 180)',
          },
          untilAt: {
            type: 'string',
            description: 'Optional ISO end timestamp for the recurring series',
          },
          maxOccurrences: {
            type: 'integer',
            description: 'Optional max number of occurrences before series ends',
          },
        },
      },
      roomKey: {
        type: 'string',
        description: 'Room identifier (defaults to current room; verified admin DM may pass a verified target room)',
      },
      targetChatId: {
        type: 'string',
        description: 'Optional WeChat chatId for atmosphere check and proactive opening',
      },
      targetSessionId: {
        type: 'string',
        description: 'Optional verified target DSH sessionId for cross-room memos created by admin DM',
      },
      targetName: {
        type: 'string',
        description: 'Optional room/chat display name resolved via target directory (admin DM only)',
      },
      idempotencyKey: {
        type: 'string',
        description: 'Optional idempotency key to deduplicate retried memo creation requests',
      },
      title: {
        type: 'string',
        description: 'Short label for the memo',
      },
      basis: {
        type: 'string',
        description: 'Context and reason why this memo was created',
      },
      windowStart: {
        type: 'string',
        description: 'ISO timestamp for start of firing window (time_nudge)',
      },
      windowEnd: {
        type: 'string',
        description: 'ISO timestamp for end of firing window (time_nudge)',
      },
      intervalHours: {
        type: 'number',
        description: 'Polling interval in hours (6-12 for news_followup, 72-168 for long_watch)',
      },
      expiresAt: {
        type: 'string',
        description: 'Optional ISO expiry timestamp (capped at 3 days for news_followup)',
      },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        description: 'Search and topic-matching keywords',
      },
      knownFacts: {
        type: 'array',
        items: { type: 'string' },
        description: 'Already known facts to filter out rehashed updates',
      },
      knownFactsUpdatedAt: {
        type: 'string',
        description: 'ISO timestamp of when knownFacts were last updated',
      },
      acceptCriteria: {
        type: 'string',
        description: 'Strict acceptance rule for long_watch official release matching',
      },
      officialDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Allowed official domains or domain/path prefixes for long_watch',
      },
      notifyWechatChatId: {
        type: 'string',
        description: 'Optional secondary owner DM for a cross-channel watch',
      },
    },
  };

  const jsonOutput = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
  };

  const whenMemoAllowed: MemoToolRegistrationOptions | undefined =
    typeof hub?.resolveSessionPrincipal === 'function'
      ? {
          when: ({ agent }) => {
            if (!agent?.id) return false;
            const p = hub.resolveSessionPrincipal!({ agent });
            if (p.isSubagent || p.delegationDepth !== 0) return false;
            return p.role !== 'worker';
          },
        }
      : undefined;

  const registerMemo = (def: MemoToolDefinition): (() => void) | void =>
    whenMemoAllowed ? tools.register!(def, whenMemoAllowed) : tools.register!(def);

  const addTool = registerMemo({
    name: 'watcher_memo_add',
    description:
      'Create a proactive reminder/memo (time_nudge, news_followup, or long_watch) or a recurring plan in Hub Memo Book. For exact reminders pass timeMode="exact" + targetAt; for recurring habits pass recurrence.',
    inputSchema: addSchema,
    parameters: addSchema,
    output: jsonOutput,
    execute: async (
      args,
      exec,
    ): Promise<{
      ok: true;
      memo: MemoRecord | null;
      plan?: MemoPlanRecord;
      activeInRoom: number;
      deduplicated: boolean;
      deferredByQuietHoursTo?: string;
    }> => {
      const access = resolveCallerAccess(ctx, hub, exec);
      const rawKind = String(args.kind || '') as MemoKind;
      if (!VALID_KINDS.has(rawKind)) {
        throw new TypeError(`Unsupported memo kind: ${String(args.kind)}`);
      }
      const intent = args.intent;
      if (intent !== undefined && intent !== 'ambient' && intent !== 'explicit') {
        throw new TypeError('Unsupported memo intent');
      }
      const rawTimeMode = asOptionalString(args.timeMode) as MemoTimeMode | null;
      if (rawTimeMode && !VALID_TIME_MODES.has(rawTimeMode)) {
        throw new TypeError(`Unsupported memo timeMode: ${rawTimeMode}`);
      }
      const basis = asOptionalString(args.basis);
      if (!basis) {
        throw new TypeError('watcher_memo_add requires a non-empty basis');
      }

      const resolvedTarget = await resolveAddTarget(ctx, hub, engine, access, args);
      const idempotencyKey = asOptionalString(args.idempotencyKey);
      const recurrence = parseRecurrenceArg(args.recurrence);

      if (recurrence) {
        if (rawKind !== 'time_nudge') {
          throw new TypeError('recurrence is only supported for kind="time_nudge"');
        }
        const created = engine.createPlan({
          idempotencyKey,
          roomKey: resolvedTarget.roomKey,
          targetSessionId: resolvedTarget.targetSessionId,
          targetChatId: resolvedTarget.targetChatId,
          source: 'tool',
          title: asOptionalString(args.title) ?? '',
          basis,
          intent,
          scheduleKind: recurrence.scheduleKind,
          timeMode: recurrence.timeMode ?? rawTimeMode ?? undefined,
          timezone: recurrence.timezone,
          rule: {
            ...recurrence.rule,
            ...(asOptionalNumber(args.graceMinutes) !== null && recurrence.rule.graceMinutes === undefined
              ? { graceMinutes: asOptionalNumber(args.graceMinutes) as number }
              : {}),
          },
          notifyWechatChatId: resolvedTarget.notifyWechatChatId,
        });
        return {
          ok: true,
          plan: created.plan,
          memo: created.occurrence,
          activeInRoom: engine.store.countActiveMemos(resolvedTarget.roomKey),
          deduplicated: created.deduplicated,
          ...(created.deferredByQuietHoursTo
            ? { deferredByQuietHoursTo: created.deferredByQuietHoursTo }
            : {}),
        };
      }

      const { memo, deduplicated, deferredByQuietHoursTo } = engine.createMemoWithIdempotency({
        kind: rawKind,
        intent,
        timeMode: rawTimeMode ?? undefined,
        targetAt: asOptionalString(args.targetAt),
        graceMinutes: asOptionalNumber(args.graceMinutes),
        idempotencyKey,
        roomKey: resolvedTarget.roomKey,
        targetSessionId: resolvedTarget.targetSessionId,
        targetChatId: resolvedTarget.targetChatId,
        source: 'tool',
        title: asOptionalString(args.title) ?? '',
        basis,
        windowStart: asOptionalString(args.windowStart),
        windowEnd: asOptionalString(args.windowEnd),
        intervalHours: asOptionalNumber(args.intervalHours),
        expiresAt: asOptionalString(args.expiresAt),
        keywords: asStringArray(args.keywords),
        knownFacts: asStringArray(args.knownFacts),
        knownFactsUpdatedAt: asOptionalString(args.knownFactsUpdatedAt),
        acceptCriteria: asOptionalString(args.acceptCriteria),
        officialDomains: asStringArray(args.officialDomains),
        notifyWechatChatId: resolvedTarget.notifyWechatChatId,
      });

      return {
        ok: true,
        memo,
        activeInRoom: engine.store.countActiveMemos(resolvedTarget.roomKey),
        deduplicated,
        ...(deferredByQuietHoursTo ? { deferredByQuietHoursTo } : {}),
      };
    },
  });

  const listSchema = {
    type: 'object',
    properties: {
      allRooms: {
        type: 'boolean',
        description: 'Explicitly list memos across all rooms (verified admin DM only)',
      },
      roomKey: { type: 'string', description: 'Optional roomKey filter' },
      targetChatId: { type: 'string', description: 'Optional WeChat chatId filter' },
      targetName: {
        type: 'string',
        description: 'Optional room/chat display name resolved via target directory (admin DM only)',
      },
      status: {
        type: 'string',
        enum: ['active', 'fired', 'torn', 'completed', 'expired'],
        description: 'Optional memo status filter',
      },
      kind: {
        type: 'string',
        enum: ['time_nudge', 'news_followup', 'long_watch'],
        description: 'Optional memo kind filter',
      },
      limit: { type: 'integer', description: 'Max number of memos to return (default 50)' },
    },
  };

  const listTool = registerMemo({
    name: 'watcher_memo_list',
    description: 'List proactive memos and recurring plans filtered by room, status, or kind.',
    inputSchema: listSchema,
    parameters: listSchema,
    output: jsonOutput,
    execute: async (
      args,
      exec,
    ): Promise<{
      ok: true;
      memos: MemoRecord[];
      plans: MemoPlanRecord[];
      count: number;
      planCount: number;
      scope: 'room' | 'all_rooms';
      roomKey: string | null;
    }> => {
      const access = resolveCallerAccess(ctx, hub, exec);
      const allRooms = args.allRooms === true;
      const reqRoomKey = canonicalizeRoomKey(asOptionalString(args.roomKey));
      const reqTargetChatId = asOptionalString(args.targetChatId);
      const reqTargetName = asOptionalString(args.targetName);
      const rawStatus = asOptionalString(args.status) as MemoStatus | null;
      const status = rawStatus && VALID_STATUSES.has(rawStatus) ? rawStatus : undefined;
      const rawKind = asOptionalString(args.kind) as MemoKind | null;
      const kind = rawKind && VALID_KINDS.has(rawKind) ? rawKind : undefined;
      const limit = asOptionalNumber(args.limit) ?? 50;

      if (allRooms) {
        if (!access.canCrossRoom) {
          throw new MemoAuthorizationError(
            'Listing memos across all rooms requires a verified tier-3 owner session.',
          );
        }
        if (reqRoomKey || reqTargetChatId || reqTargetName) {
          throw new MemoTargetError(
            'MEMO_TARGET_INVALID',
            'Cannot combine allRooms=true with a specific room filter.',
          );
        }
        const memos = engine.store.listMemos({ status, kind, limit });
        const plans = engine.store.listPlans({ status: ['active', 'paused'], limit });
        return {
          ok: true,
          memos,
          plans,
          count: memos.length,
          planCount: plans.length,
          scope: 'all_rooms',
          roomKey: null,
        };
      }

      assertConsistentWechatTargets(reqRoomKey, reqTargetChatId, null);

      if (!access.canCrossRoom) {
        if (access.role === 'unknown') {
          throw new MemoAuthorizationError(
            'Unknown or unauthorized session cannot list memos.',
          );
        }
        if (reqTargetName !== null) {
          throw new MemoAuthorizationError(
            'Cross-room target lookup requires a verified tier-3 owner session.',
          );
        }
        const boundRoom =
          access.role === 'worker'
            ? (access.boundThreadKey ?? access.currentRoomKey)
            : access.currentRoomKey;
        if (!boundRoom) {
          throw new MemoAuthorizationError(
            'Unauthorized session without a bound room cannot list memos.',
          );
        }
        const boundChatId = extractChatIdFromRoomKey(boundRoom) ?? access.boundChatId;
        if (reqRoomKey !== null && reqRoomKey !== boundRoom) {
          throw new MemoAuthorizationError('Cannot list memos for another room.');
        }
        if (reqTargetChatId !== null && reqTargetChatId !== boundChatId) {
          throw new MemoAuthorizationError('Cannot list memos for another chat.');
        }
        const memos = engine.store.listMemos({
          roomKey: boundRoom,
          status,
          kind,
          limit,
        });
        const plans = engine.store.listPlans({
          roomKey: boundRoom,
          status: ['active', 'paused'],
          limit,
        });
        return {
          ok: true,
          memos,
          plans,
          count: memos.length,
          planCount: plans.length,
          scope: 'room',
          roomKey: boundRoom,
        };
      }

      let targetRoomKey: string | null = null;
      const hasExplicitFilter = Boolean(reqRoomKey || reqTargetChatId || reqTargetName);
      if (!hasExplicitFilter) {
        targetRoomKey =
          access.currentRoomKey ??
          (access.boundChatId ? `wechat:${access.boundChatId}` : `session:${access.sessionId}`);
      } else if (
        !reqTargetName &&
        access.currentRoomKey !== null &&
        (!reqRoomKey || reqRoomKey === access.currentRoomKey) &&
        (!reqTargetChatId || reqTargetChatId === access.boundChatId)
      ) {
        targetRoomKey = access.currentRoomKey;
      } else {
        const lookup = await resolveDirectoryTarget(ctx, hub, {
          roomKey: reqRoomKey,
          targetChatId: reqTargetChatId,
          notifyWechatChatId: null,
          targetSessionId: null,
          targetName: reqTargetName,
        });
        if (lookup.status === 'matched' && lookup.target) {
          targetRoomKey = lookup.target.roomKey;
        } else if (lookup.hasDirectory) {
          if (
            reqTargetName !== null ||
            reqTargetChatId !== null ||
            isChatRoomKey(reqRoomKey) ||
            !reqRoomKey
          ) {
            throw new MemoTargetError(
              'MEMO_TARGET_NOT_FOUND',
              'Target room not found in target directory.',
            );
          }
          targetRoomKey = reqRoomKey;
        } else {
          if (reqTargetName !== null) {
            throw new MemoTargetError(
              'MEMO_TARGET_INVALID',
              'Cannot resolve targetName without a target directory service.',
            );
          }
          targetRoomKey = reqRoomKey ?? (reqTargetChatId ? `wechat:${reqTargetChatId}` : null);
        }
      }

      if (!targetRoomKey) {
        throw new MemoTargetError('MEMO_TARGET_INVALID', 'Unable to determine target room for list.');
      }

      const memos = engine.store.listMemos({
        roomKey: targetRoomKey,
        status,
        kind,
        limit,
      });
      const plans = engine.store.listPlans({
        roomKey: targetRoomKey,
        status: ['active', 'paused'],
        limit,
      });
      return {
        ok: true,
        memos,
        plans,
        count: memos.length,
        planCount: plans.length,
        scope: 'room',
        roomKey: targetRoomKey,
      };
    },
  });

  const cancelSchema = {
    type: 'object',
    required: ['memoId'],
    properties: {
      memoId: { type: 'string', description: 'ID of the memo to cancel' },
      scope: {
        type: 'string',
        enum: ['occurrence', 'series'],
        description:
          'Required when cancelling a recurring plan occurrence: "occurrence" skips only this time; "series" cancels the entire recurring plan',
      },
      roomKey: {
        type: 'string',
        description: 'Optional roomKey ownership verification (recommended for admin cross-room cancel)',
      },
      reason: { type: 'string', description: 'Optional cancellation reason' },
    },
  };

  const cancelTool = registerMemo({
    name: 'watcher_memo_cancel',
    description:
      'Cancel (tear up) an active proactive memo by ID. For recurring memos with a planId, pass scope="occurrence" or scope="series".',
    inputSchema: cancelSchema,
    parameters: cancelSchema,
    output: jsonOutput,
    execute: async (
      args,
      exec,
    ): Promise<{
      ok: boolean;
      memo: MemoRecord | null;
      plan?: MemoPlanRecord | null;
      scope?: 'occurrence' | 'series';
      errorCode?: string;
      planId?: string;
      detail: string;
    }> => {
      const access = resolveCallerAccess(ctx, hub, exec);
      const memoId = asOptionalString(args.memoId);
      if (!memoId) {
        throw new TypeError('watcher_memo_cancel requires memoId');
      }
      const reason = asOptionalString(args.reason) ?? 'cancelled_by_tool';
      const reqRoomKey = canonicalizeRoomKey(asOptionalString(args.roomKey));
      const rawScope = asOptionalString(args.scope);
      if (rawScope !== null && rawScope !== 'occurrence' && rawScope !== 'series') {
        throw new TypeError('watcher_memo_cancel scope must be "occurrence" or "series"');
      }
      const scope = rawScope as 'occurrence' | 'series' | null;

      const authScope = resolveMutationScope(access, reqRoomKey);
      if (!authScope) {
        return { ok: false, memo: null, detail: CANCEL_DENIED_DETAIL };
      }

      const targetMemo = engine.store.getMemo(memoId);
      const deniedDetail = authScope.allowCrossRoom
        ? 'Memo not found or not cancellable'
        : CANCEL_DENIED_DETAIL;

      if (!targetMemo || targetMemo.status !== 'active') {
        return { ok: false, memo: null, detail: deniedDetail };
      }
      if (!authScope.allowCrossRoom && targetMemo.roomKey !== authScope.roomKey) {
        return { ok: false, memo: null, detail: CANCEL_DENIED_DETAIL };
      }
      if (authScope.allowCrossRoom && authScope.roomKey && targetMemo.roomKey !== authScope.roomKey) {
        return { ok: false, memo: null, detail: deniedDetail };
      }

      if (targetMemo.planId) {
        if (!scope) {
          return {
            ok: false,
            memo: null,
            errorCode: 'SCOPE_REQUIRED',
            planId: targetMemo.planId,
            detail:
              'This memo belongs to a recurring plan. Specify scope="occurrence" to cancel only this occurrence, or scope="series" to cancel the entire recurring plan.',
          };
        }
        if (scope === 'series') {
          const cancelledPlan = engine.cancelPlan(targetMemo.planId, {
            reason,
            roomKey: authScope.roomKey,
            allowCrossRoom: authScope.allowCrossRoom,
          });
          if (!cancelledPlan) {
            return { ok: false, memo: null, detail: deniedDetail };
          }
          return {
            ok: true,
            memo: engine.store.getMemo(memoId),
            plan: cancelledPlan,
            scope: 'series',
            detail: `Cancelled recurring plan ${targetMemo.planId}`,
          };
        }
        const updated = engine.cancelMemo(memoId, reason, {
          roomKey: authScope.roomKey,
          allowCrossRoom: authScope.allowCrossRoom,
          scope: 'occurrence',
        });
        if (!updated) {
          return { ok: false, memo: null, detail: deniedDetail };
        }
        return {
          ok: true,
          memo: updated,
          plan: engine.getPlan(targetMemo.planId),
          scope: 'occurrence',
          detail: `Cancelled occurrence ${memoId} and kept plan ${targetMemo.planId} active`,
        };
      }

      const updated = engine.cancelMemo(memoId, reason, {
        roomKey: authScope.roomKey,
        allowCrossRoom: authScope.allowCrossRoom,
      });
      if (!updated) {
        return { ok: false, memo: null, detail: deniedDetail };
      }
      return { ok: true, memo: updated, detail: `Cancelled memo ${memoId}` };
    },
  });

  const recordDoneSchema = {
    type: 'object',
    properties: {
      memoId: { type: 'string', description: 'Optional memo ID to mark done' },
      planId: { type: 'string', description: 'Optional recurring plan ID to mark done today' },
      roomKey: {
        type: 'string',
        description: 'Optional roomKey verification (admin cross-room)',
      },
      note: { type: 'string', description: 'Optional short note about completion' },
    },
  };

  const recordDoneTool = registerMemo({
    name: 'watcher_memo_record_done',
    description:
      'Mark a reminder or recurring habit done for today. Automatically prevents duplicate same-day reminders and re-anchors interval plans from now.',
    inputSchema: recordDoneSchema,
    parameters: recordDoneSchema,
    output: jsonOutput,
    execute: async (
      args,
      exec,
    ): Promise<{
      ok: boolean;
      plan?: MemoPlanRecord | null;
      fact?: MemoFactRecord | null;
      memo?: MemoRecord | null;
      previousMemo?: MemoRecord | null;
      detail: string;
    }> => {
      const access = resolveCallerAccess(ctx, hub, exec);
      const memoId = asOptionalString(args.memoId);
      const planId = asOptionalString(args.planId);
      if (!memoId && !planId) {
        throw new TypeError('watcher_memo_record_done requires planId or memoId');
      }
      const reqRoomKey = canonicalizeRoomKey(asOptionalString(args.roomKey));
      const note = asOptionalString(args.note);

      if (
        access.role === 'unknown' ||
        (access.role === 'worker' && access.trustLevel === 'untrusted')
      ) {
        throw new MemoAuthorizationError('Unauthorized session cannot record memo completion.');
      }
      const authScope = resolveMutationScope(access, reqRoomKey);
      if (!authScope) {
        throw new MemoAuthorizationError('Cannot record memo completion for another room.');
      }

      const targetId = planId ?? memoId!;
      const doneRes = engine.recordPlanDone(targetId, {
        roomKey: authScope.roomKey,
        allowCrossRoom: authScope.allowCrossRoom,
        note,
      });
      if (doneRes) {
        return {
          ok: true,
          plan: doneRes.plan,
          fact: doneRes.fact,
          memo: doneRes.occurrence,
          previousMemo: doneRes.previousOccurrence,
          detail: `Recorded done for plan ${doneRes.plan.id}`,
        };
      }

      if (memoId) {
        const memo = engine.store.getMemo(memoId);
        if (
          memo &&
          memo.status === 'active' &&
          !memo.planId &&
          (authScope.allowCrossRoom
            ? !authScope.roomKey || memo.roomKey === authScope.roomKey
            : memo.roomKey === authScope.roomKey)
        ) {
          const updated = engine.store.updateMemoStatus(memo.id, 'completed', {
            deliveryStatus: 'skipped',
            reasonCode: 'fact_done',
            resultSummary: note || 'fact_done',
            nextCheckAt: null,
          });
          return {
            ok: true,
            plan: null,
            fact: null,
            memo: updated,
            detail: `Marked memo ${memo.id} as done`,
          };
        }
      }

      return { ok: false, detail: PLAN_NOT_FOUND_DETAIL };
    },
  });

  const planUpdateSchema = {
    type: 'object',
    required: ['action'],
    properties: {
      planId: { type: 'string', description: 'Optional recurring plan ID' },
      memoId: { type: 'string', description: 'Optional occurrence memo ID belonging to the plan' },
      roomKey: {
        type: 'string',
        description: 'Optional roomKey verification (admin cross-room)',
      },
      action: {
        type: 'string',
        enum: [
          'pause',
          'resume',
          'skip_next',
          'set_interval',
          'temporary_override',
          'reanchor',
          'cancel_series',
        ],
        description: 'Plan update action',
      },
      pausedUntil: {
        type: 'string',
        description: 'Optional ISO timestamp until which the plan stays paused (for pause)',
      },
      everyMinutes: {
        type: 'integer',
        description: 'Interval minutes 15-720 (for set_interval or temporary_override)',
      },
      expiresAt: {
        type: 'string',
        description: 'ISO expiry timestamp for temporary_override',
      },
      reason: {
        type: 'string',
        description: 'Optional reason for the plan update',
      },
    },
  };

  const planUpdateTool = registerMemo({
    name: 'watcher_memo_plan_update',
    description:
      'Update a recurring memo plan: pause, resume, skip_next, set_interval, temporary_override, reanchor, or cancel_series.',
    inputSchema: planUpdateSchema,
    parameters: planUpdateSchema,
    output: jsonOutput,
    execute: async (
      args,
      exec,
    ): Promise<{
      ok: boolean;
      action: string;
      plan: MemoPlanRecord | null;
      memo?: MemoRecord | null;
      detail: string;
    }> => {
      const access = resolveCallerAccess(ctx, hub, exec);
      const action = asOptionalString(args.action) ?? '';
      if (!VALID_PLAN_UPDATE_ACTIONS.has(action)) {
        throw new TypeError(`Unsupported plan update action: ${String(args.action)}`);
      }
      const rawPlanId = asOptionalString(args.planId);
      const rawMemoId = asOptionalString(args.memoId);
      if (!rawPlanId && !rawMemoId) {
        throw new TypeError('watcher_memo_plan_update requires planId or memoId');
      }
      const reqRoomKey = canonicalizeRoomKey(asOptionalString(args.roomKey));
      if (
        access.role === 'unknown' ||
        (access.role === 'worker' && access.trustLevel === 'untrusted')
      ) {
        throw new MemoAuthorizationError('Unauthorized session cannot update memo plans.');
      }
      const authScope = resolveMutationScope(access, reqRoomKey);
      if (!authScope) {
        throw new MemoAuthorizationError('Cannot update memo plan for another room.');
      }

      let targetPlanId = rawPlanId;
      if (!targetPlanId && rawMemoId) {
        const memo = engine.store.getMemo(rawMemoId);
        if (
          memo?.planId &&
          (authScope.allowCrossRoom
            ? !authScope.roomKey || memo.roomKey === authScope.roomKey
            : memo.roomKey === authScope.roomKey)
        ) {
          targetPlanId = memo.planId;
        }
      }
      if (!targetPlanId) {
        return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
      }

      const reason = asOptionalString(args.reason) ?? undefined;
      if (action === 'pause') {
        const plan = engine.pausePlan(targetPlanId, {
          reason,
          until: asOptionalString(args.pausedUntil),
          roomKey: authScope.roomKey,
          allowCrossRoom: authScope.allowCrossRoom,
        });
        if (!plan) return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
        return { ok: true, action, plan, memo: null, detail: `Paused plan ${plan.id}` };
      }
      if (action === 'resume') {
        const plan = engine.resumePlan(targetPlanId, {
          roomKey: authScope.roomKey,
          allowCrossRoom: authScope.allowCrossRoom,
        });
        if (!plan) return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
        return {
          ok: true,
          action,
          plan,
          memo: engine.store.getActiveOccurrenceForPlan(plan.id),
          detail: `Resumed plan ${plan.id}`,
        };
      }
      if (action === 'skip_next') {
        const plan = engine.skipPlan(targetPlanId, {
          reason,
          roomKey: authScope.roomKey,
          allowCrossRoom: authScope.allowCrossRoom,
        });
        if (!plan) return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
        return {
          ok: true,
          action,
          plan,
          memo: engine.store.getActiveOccurrenceForPlan(plan.id),
          detail: `Skipped next occurrence for plan ${plan.id}`,
        };
      }
      if (action === 'cancel_series') {
        const plan = engine.cancelPlan(targetPlanId, {
          reason,
          roomKey: authScope.roomKey,
          allowCrossRoom: authScope.allowCrossRoom,
        });
        if (!plan) return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
        return { ok: true, action, plan, memo: null, detail: `Cancelled plan ${plan.id}` };
      }

      const updated = engine.updatePlanSchedule(targetPlanId, {
        action: action as 'set_interval' | 'temporary_override' | 'reanchor',
        everyMinutes: asOptionalNumber(args.everyMinutes) ?? undefined,
        expiresAt: asOptionalString(args.expiresAt) ?? undefined,
        reason,
        roomKey: authScope.roomKey,
        allowCrossRoom: authScope.allowCrossRoom,
      });
      if (!updated) return { ok: false, action, plan: null, detail: PLAN_NOT_FOUND_DETAIL };
      return {
        ok: true,
        action,
        plan: updated.plan,
        memo: updated.occurrence,
        detail: `Updated plan ${updated.plan.id} (${action})`,
      };
    },
  });

  return [addTool, listTool, cancelTool, recordDoneTool, planUpdateTool].filter(
    (dispose): dispose is () => void => typeof dispose === 'function',
  );
}

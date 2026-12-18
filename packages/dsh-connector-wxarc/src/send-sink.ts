import { randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ActionSink,
  HubService,
  SinkInvokeInput,
  SinkInvokeResult,
  VaultVisibility,
  WatcherDb,
  WatcherService,
  WechatReceiptOrigin,
  WechatSendMemoRef,
  WechatSendResult,
  WechatTransport,
} from '@local/dsh-hub/contracts';
import {
  MAX_PROACTIVE_MENTIONS,
  MAX_PROACTIVE_SEGMENTS,
  normalizeProactiveMemoRef,
  normalizeProactiveMentions,
  normalizeProactiveParts,
} from './automation.js';
import { normalizeWechatReceiptOrigin } from './transport.js';

export const WXARC_SEND_SINK_ID = 'wxarc.send';
export const WXARC_PROACTIVE_SEND_TOOL = 'wxarc_proactive_send';

export interface WechatSendSinkConfig {
  ownId?: string;
  blockedOwnIds?: string[];
  defaultNotifyTarget?: string;
  allowedTargets?: string[];
  requireApprovalByDefault?: boolean;
  controllerId?: string;
  resolveControllerId?: () => string | undefined;
  isTargetAllowed?: (chatId: string) => boolean;
  validateImagePath?: (imagePath: string) => void;
  resolveTargetCircle?: (chatId: string) => VaultVisibility | null | undefined;
  resolveSticker?: (stickerId: string) => { id: string; caption?: string } | null | undefined;
}

export type DbHandle = WatcherDb | DatabaseSync | null | undefined;

export interface CreateWechatSendSinkOptions {
  transport: WechatTransport;
  config?: WechatSendSinkConfig;
  db?: DbHandle;
}

export interface ExtendedWechatSinkInput extends SinkInvokeInput {
  workstreamId?: string;
}

export interface ToolExecutionContext {
  callId?: string;
  agent?: {
    id?: string;
    session?: {
      id?: string;
      header?: {
        cwd?: string;
        delegationDepth?: number;
        origin?: string;
        parentSession?: string;
        parentSessionId?: string;
        rootSessionId?: string;
      };
    };
  };
}

export interface WechatToolDefinition {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  output?: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => Array<{ type: string; text: string }>;
  };
  execute: (
    args: Record<string, unknown>,
    exec?: ToolExecutionContext,
  ) => Promise<SinkInvokeResult>;
}

export interface WechatToolRegistrationOptions {
  when?: (context: { agent?: ToolExecutionContext['agent'] }) => boolean;
}

export interface ToolsRegistryLike {
  register?: (
    def: WechatToolDefinition,
    options?: WechatToolRegistrationOptions,
  ) => (() => void) | void;
}

export type WechatToolHubLike = Pick<HubService, 'invokeSink'> &
  Partial<
    Pick<
      HubService,
      'resolveSessionPrincipal' | 'isSessionTainted' | 'guard'
    >
  >;

export interface WechatToolContextLike {
  hub?: WechatToolHubLike;
  watcher?: WechatToolHubLike | Pick<WatcherService, 'invokeSink'>;
  get?: (serviceName: string) => unknown;
  tools?: ToolsRegistryLike;
}

function resolveSqlite(db: DbHandle): DatabaseSync | null {
  if (!db) return null;
  if ('prepare' in db && typeof db.prepare === 'function') return db;
  if ('db' in db && db.db && typeof db.db.prepare === 'function') return db.db;
  return null;
}

const ALLOWED_PROACTIVE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg']);

function resolveEffectiveControllerId(config: WechatSendSinkConfig): string {
  const dynamic = config.resolveControllerId?.()?.trim();
  if (dynamic) return dynamic;
  return typeof config.controllerId === 'string' ? config.controllerId.trim() : '';
}

function resolveDefaultTarget(config: WechatSendSinkConfig): string {
  const configured =
    typeof config.defaultNotifyTarget === 'string' ? config.defaultNotifyTarget.trim() : '';
  if (configured && configured !== 'filehelper') {
    return configured;
  }
  const controllerId = resolveEffectiveControllerId(config);
  if (controllerId) {
    return controllerId;
  }
  return configured || 'filehelper';
}

function normalizeImagePath(
  raw: unknown,
): { ok: true; imagePath?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'imagePath must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true };
  }
  if (trimmed.includes('\0') || !isAbsolute(trimmed)) {
    return { ok: false, error: 'imagePath must be an absolute local path' };
  }
  const ext = extname(trimmed).toLowerCase();
  if (!ALLOWED_PROACTIVE_IMAGE_EXTS.has(ext)) {
    return { ok: false, error: 'imagePath must end with .png, .jpg, or .jpeg' };
  }
  return { ok: true, imagePath: trimmed };
}

function normalizeStickerId(
  raw: unknown,
): { ok: true; stickerId?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'stickerId must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true };
  }
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(trimmed)) {
    return { ok: false, error: 'Invalid stickerId format' };
  }
  return { ok: true, stickerId: trimmed };
}

function normalizeSegments(
  payload: Record<string, unknown>,
  allowEmpty = false,
): { ok: true; segments: string[] } | { ok: false; error: string } {
  const raw = payload.segments ?? payload.messages ?? payload.text;
  if (allowEmpty && (raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0))) {
    return { ok: true, segments: [] };
  }
  if (typeof raw !== 'string' && !Array.isArray(raw)) {
    return {
      ok: false,
      error: `WeChat message must contain between 1 and ${MAX_PROACTIVE_SEGMENTS} non-empty segments`,
    };
  }
  const normalized = normalizeProactiveParts(raw as string | string[], allowEmpty);
  if (!normalized.ok) {
    return normalized;
  }
  return { ok: true, segments: normalized.parts };
}

function isTargetAllowed(chatId: string, allowedTargets?: string[]): boolean {
  if (!Array.isArray(allowedTargets) || allowedTargets.length === 0) return true;
  if (allowedTargets.includes('*')) return true;
  return allowedTargets.includes(chatId);
}

function checkTargetAllowed(chatId: string, config: WechatSendSinkConfig): boolean {
  if (typeof config.isTargetAllowed === 'function') {
    return config.isTargetAllowed(chatId);
  }
  return isTargetAllowed(chatId, config.allowedTargets);
}

function getDraftStatusInDb(sqlite: DatabaseSync | null, idempotencyKey: string): string | null {
  if (!sqlite || !idempotencyKey) return null;
  try {
    const row = sqlite
      .prepare('SELECT status FROM staged_drafts WHERE idempotency_key = ?')
      .get(idempotencyKey) as { status?: string } | undefined;
    return row?.status ?? null;
  } catch {
    return null;
  }
}

function formatWechatPreviewText(
  chatId: string,
  body: string,
  mentions: string[],
  stickerId?: string,
  imagePath?: string,
): string {
  const mentionTag =
    mentions.length > 0
      ? ` ${mentions.map((m) => `@${m.replace(/^@+/, '')}`).join(' ')}`
      : '';
  const mediaTags: string[] = [];
  if (imagePath) {
    mediaTags.push(`[图片: ${basename(imagePath)}]`);
  }
  if (stickerId) {
    mediaTags.push(`[表情包: ${stickerId}]`);
  }
  const mediaTag = mediaTags.join(' ');
  const trimmedBody = body.trim().slice(0, 120);
  const content =
    trimmedBody && mediaTag
      ? `${trimmedBody} ${mediaTag}`
      : trimmedBody || mediaTag;
  return `[WeChat -> ${chatId}${mentionTag}] ${content}`;
}

function persistWechatDraft(
  sqlite: DatabaseSync | null,
  params: {
    sinkId: string;
    input: ExtendedWechatSinkInput;
    chatId: string;
    segments: string[];
    mentions: string[];
    stickerId?: string;
    imagePath?: string;
  },
): { draftId: string; previewText: string } {
  const { sinkId, input, chatId, segments, mentions, stickerId, imagePath } = params;
  const draftId = `drf_${randomUUID()}`;
  const idempotencyKey =
    input.idempotencyKey || `wxarc-draft:${chatId}:${draftId}`;
  const previewText =
    input.previewText ||
    formatWechatPreviewText(chatId, segments.join(' / '), mentions, stickerId, imagePath);

  if (!sqlite) {
    return { draftId: idempotencyKey, previewText };
  }

  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO staged_drafts (
         id, sink_id, sink_kind, action, workstream_id, session_id,
         target_json, payload_json, preview_text, idempotency_key, status, created_at, updated_at
       ) VALUES (?, ?, 'irreversible-gui', ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`,
    )
    .run(
      draftId,
      sinkId,
      String(input.action || 'send'),
      input.workstreamId ?? null,
      input.sessionId ?? null,
      JSON.stringify(input.target ?? { chatId }),
      JSON.stringify({
        ...input.payload,
        text: segments,
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(imagePath ? { imagePath } : {}),
        ...(stickerId ? { stickerId } : {}),
      }),
      previewText,
      idempotencyKey,
      now,
      now,
    );

  const existing = sqlite
    .prepare('SELECT id FROM staged_drafts WHERE idempotency_key = ?')
    .get(idempotencyKey) as { id?: string } | undefined;
  return { draftId: existing?.id || draftId, previewText };
}

function markDraftStatus(
  sqlite: DatabaseSync | null,
  idempotencyKey: string,
  status: 'executed' | 'uncertain',
  receipt: Record<string, unknown>,
): void {
  if (!sqlite || !idempotencyKey) return;
  try {
    sqlite
      .prepare(
        'UPDATE staged_drafts SET status = ?, receipt_json = ?, updated_at = ? WHERE idempotency_key = ?',
      )
      .run(status, JSON.stringify(receipt), new Date().toISOString(), idempotencyKey);
  } catch {
    void 0;
  }
}

function sanitizeProactiveSendToolOutput(value: unknown): SinkInvokeResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { status: 'failed', detail: 'invalid_sink_result' };
  }
  const raw = value as Record<string, unknown>;
  const status =
    raw.status === 'executed' ||
    raw.status === 'staged' ||
    raw.status === 'skipped' ||
    raw.status === 'uncertain' ||
    raw.status === 'failed'
      ? raw.status
      : 'failed';
  return {
    status,
    ...(typeof raw.receiptId === 'string' ? { receiptId: raw.receiptId } : {}),
    ...(typeof raw.draftId === 'string' ? { draftId: raw.draftId } : {}),
    ...(typeof raw.externalUrl === 'string' ? { externalUrl: raw.externalUrl } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    ...(typeof raw.idempotentReplay === 'boolean'
      ? { idempotentReplay: raw.idempotentReplay }
      : {}),
    ...(typeof raw.stageOnlyForced === 'boolean' ? { stageOnlyForced: raw.stageOnlyForced } : {}),
    ...(typeof raw.publicTaintWarning === 'boolean'
      ? { publicTaintWarning: raw.publicTaintWarning }
      : {}),
    ...(typeof raw.warningText === 'string' ? { warningText: raw.warningText } : {}),
  };
}

function mapTransportResult(result: WechatSendResult): SinkInvokeResult {
  const receiptOrigin = normalizeWechatReceiptOrigin(result.receiptOrigin);
  if (result.status === 'sent') {
    const isReplay =
      result.idempotentReplay === true ||
      (typeof result.detail === 'string' &&
        result.detail.includes('Idempotent replay: already sent'));
    return {
      status: 'executed',
      receiptId: result.deliveryId,
      detail: result.detail,
      ...(isReplay ? { idempotentReplay: true } : {}),
      ...(receiptOrigin ? { receiptOrigin } : {}),
    };
  }
  if (result.status === 'staged') {
    const isReplay =
      result.idempotentReplay === true ||
      (typeof result.detail === 'string' && result.detail.includes('Draft already staged'));
    return {
      status: 'staged',
      draftId: result.deliveryId,
      detail: result.detail,
      ...(isReplay ? { idempotentReplay: true } : {}),
      ...(receiptOrigin ? { receiptOrigin } : {}),
    };
  }
  if (result.status === 'uncertain') {
    return {
      status: 'uncertain',
      receiptId: result.deliveryId,
      detail: result.detail || 'Delivery outcome uncertain; never automatically replayed',
    };
  }
  if (result.status === 'skipped') {
    return {
      status: 'skipped',
      receiptId: result.deliveryId,
      detail: result.detail,
    };
  }
  return {
    status: 'failed',
    receiptId: result.deliveryId,
    detail: result.detail || 'WeChat delivery failed',
  };
}

export function createWechatSendSink(options: CreateWechatSendSinkOptions): ActionSink {
  const { transport, config = {}, db = null } = options;
  const sqlite = resolveSqlite(db);
  const blockedOwnIds = new Set(
    (config.blockedOwnIds ?? []).map((id) => String(id || '').trim()).filter(Boolean),
  );
  const uncertainKeys = new Map<string, { chatId: string; result: SinkInvokeResult }>();
  const executedKeys = new Map<string, { chatId: string; result: SinkInvokeResult }>();
  let serialTail: Promise<void> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = serialTail.then(fn);
    serialTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    id: WXARC_SEND_SINK_ID,
    label: 'WeChat Proactive Send Sink (macOS wxarc)',
    kind: 'irreversible-gui',
    requiresApproval: config.requireApprovalByDefault !== false,

    async invoke(rawInput: SinkInvokeInput, signal?: AbortSignal): Promise<SinkInvokeResult> {
      const input = rawInput as ExtendedWechatSinkInput;
      const explicitChatId = String(
        input?.target?.chatId || input?.target?.session || '',
      ).trim();
      const chatId = explicitChatId || resolveDefaultTarget(config);

      if (!chatId) {
        return { status: 'failed', detail: 'Missing target.chatId for wxarc.send' };
      }

      if (!checkTargetAllowed(chatId, config)) {
        return {
          status: 'skipped',
          detail: `Target chat "${chatId}" is not in allowedTargets`,
        };
      }

      const imageCheck = normalizeImagePath(input.payload?.imagePath);
      if (!imageCheck.ok) {
        return { status: 'failed', detail: imageCheck.error };
      }
      const imagePath = imageCheck.imagePath;
      if (imagePath && config.validateImagePath) {
        try {
          config.validateImagePath(imagePath);
        } catch (err) {
          return {
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }

      const stickerCheck = normalizeStickerId(input.payload?.stickerId);
      if (!stickerCheck.ok) {
        return { status: 'failed', detail: stickerCheck.error };
      }
      const stickerId = stickerCheck.stickerId;
      if (stickerId && config.resolveSticker) {
        const resolvedSticker = config.resolveSticker(stickerId);
        if (!resolvedSticker) {
          return {
            status: 'failed',
            detail: `Sticker "${stickerId}" not found in sticker library`,
          };
        }
      }

      const normalized = normalizeSegments(input.payload ?? {}, Boolean(stickerId || imagePath));
      if (!normalized.ok) {
        return { status: 'failed', detail: normalized.error };
      }

      const mentionsCheck = normalizeProactiveMentions(input.payload?.mentions, chatId);
      if (!mentionsCheck.ok) {
        return { status: 'failed', detail: mentionsCheck.error };
      }
      const mentions = mentionsCheck.mentions;
      if (mentions.length > 0 && normalized.segments.length === 0) {
        return { status: 'failed', detail: 'mentions requires at least one text segment' };
      }

      const idempotencyKey = String(input.idempotencyKey || '').trim();
      if (!idempotencyKey) {
        return { status: 'failed', detail: 'Missing idempotencyKey for wxarc.send' };
      }

      const priorUncertain = uncertainKeys.get(idempotencyKey);
      if (priorUncertain) {
        if (priorUncertain.chatId && chatId && priorUncertain.chatId !== chatId) {
          return { status: 'failed', detail: 'idempotency_key_target_mismatch' };
        }
        return priorUncertain.result;
      }

      const priorExecuted = executedKeys.get(idempotencyKey);
      if (priorExecuted) {
        if (priorExecuted.chatId && chatId && priorExecuted.chatId !== chatId) {
          return { status: 'failed', detail: 'idempotency_key_target_mismatch' };
        }
        return {
          ...priorExecuted.result,
          idempotentReplay: true,
        };
      }

      const dbStatus = getDraftStatusInDb(sqlite, idempotencyKey);
      if (dbStatus === 'uncertain') {
        const result: SinkInvokeResult = {
          status: 'uncertain',
          detail: 'Prior delivery is uncertain in durable state; refusing automatic replay',
        };
        uncertainKeys.set(idempotencyKey, { chatId, result });
        return result;
      }

      const approvedInDb = dbStatus === 'approved' || dbStatus === 'executing';
      const mustStage =
        input.stageOnly === true ||
        (config.requireApprovalByDefault === true && input.approved !== true && !approvedInDb);

      if (mustStage) {
        const { draftId } = persistWechatDraft(sqlite, {
          sinkId: WXARC_SEND_SINK_ID,
          input,
          chatId,
          segments: normalized.segments,
          mentions,
          stickerId,
          imagePath,
        });
        const mediaParts = [
          ...(imagePath ? [`image ${basename(imagePath)}`] : []),
          ...(stickerId ? [`sticker ${stickerId}`] : []),
        ];
        return {
          status: 'staged',
          draftId,
          detail:
            mediaParts.length > 0
              ? normalized.segments.length > 0
                ? `Staged WeChat draft (${normalized.segments.length} segment(s) + ${mediaParts.join(' + ')}) for ${chatId}`
                : `Staged WeChat draft (${mediaParts.join(' + ')}) for ${chatId}`
              : `Staged WeChat draft (${normalized.segments.length} segment(s)) for ${chatId}`,
        };
      }

      return enqueue(async () => {
        const expectedOwnId = String(
          input?.target?.expectedOwnId || config.ownId || '',
        ).trim();

        if (expectedOwnId || blockedOwnIds.size > 0) {
          const st = await transport.status(signal);
          const actualOwnId = String(st.ownId || '').trim();

          if (actualOwnId && blockedOwnIds.has(actualOwnId)) {
            return {
              status: 'failed',
              detail: `Blocked send from forbidden personal WeChat account "${actualOwnId}"`,
            };
          }

          if (expectedOwnId) {
            if (!actualOwnId) {
              return {
                status: 'failed',
                detail: `Cannot verify WeChat ownId: transport did not report ownId (expected "${expectedOwnId}")`,
              };
            }
            if (actualOwnId !== expectedOwnId) {
              return {
                status: 'failed',
                detail: `WeChat ownId mismatch: expected "${expectedOwnId}", got "${actualOwnId}"`,
              };
            }
          }
        }

        const reason =
          typeof input.payload?.reason === 'string' ? input.payload.reason : undefined;
        const rawRequireOwnerId =
          input.payload?.requireOwnerId ?? input.target?.requireOwnerId;
        const requireOwnerId =
          typeof rawRequireOwnerId === 'string' && rawRequireOwnerId.trim()
            ? rawRequireOwnerId.trim()
            : undefined;
        const rawOwnerRevision =
          input.payload?.ownerRevision ?? input.target?.ownerRevision;
        const ownerRevision =
          typeof rawOwnerRevision === 'number' && Number.isFinite(rawOwnerRevision)
            ? Math.trunc(rawOwnerRevision)
            : undefined;
        const memoRef = normalizeProactiveMemoRef(input.payload?.memoRef) ?? undefined;
        const receiptOrigin = normalizeWechatReceiptOrigin(input.payload?.receiptOrigin) ?? undefined;

        try {
          const transportSend = transport.send as (
            req: {
              chatId: string;
              text: string | string[];
              idempotencyKey: string;
              mode?: 'send' | 'draft';
              reason?: string;
              expectedOwnId?: string;
              mentions?: string[];
              imagePath?: string;
              stickerId?: string;
              memoRef?: WechatSendMemoRef;
              requireOwnerId?: string;
              ownerRevision?: number;
              receiptOrigin?: WechatReceiptOrigin;
            },
            sig?: AbortSignal,
          ) => Promise<WechatSendResult>;

          const sendResult = await transportSend.call(
            transport,
            {
              chatId,
              text:
                normalized.segments.length === 0
                  ? ''
                  : normalized.segments.length === 1
                    ? normalized.segments[0]
                    : normalized.segments,
              idempotencyKey,
              mode: 'send',
              reason,
              expectedOwnId: expectedOwnId || undefined,
              ...(mentions.length > 0 ? { mentions } : {}),
              ...(imagePath ? { imagePath } : {}),
              ...(stickerId ? { stickerId } : {}),
              ...(memoRef ? { memoRef } : {}),
              ...(requireOwnerId ? { requireOwnerId } : {}),
              ...(ownerRevision !== undefined ? { ownerRevision } : {}),
              ...(receiptOrigin ? { receiptOrigin } : {}),
            },
            signal,
          );

          const mapped = mapTransportResult(sendResult);
          if (mapped.status === 'uncertain') {
            uncertainKeys.set(idempotencyKey, { chatId, result: mapped });
            markDraftStatus(sqlite, idempotencyKey, 'uncertain', { ...mapped });
          } else if (mapped.status === 'executed') {
            executedKeys.set(idempotencyKey, { chatId, result: mapped });
            markDraftStatus(sqlite, idempotencyKey, 'executed', { ...mapped });
          }
          return mapped;
        } catch (err) {
          const uncertainResult: SinkInvokeResult = {
            status: 'uncertain',
            detail: `Mid-send error (${err instanceof Error ? err.message : String(err)}); marked uncertain and never automatically replayed`,
          };
          uncertainKeys.set(idempotencyKey, { chatId, result: uncertainResult });
          markDraftStatus(sqlite, idempotencyKey, 'uncertain', { ...uncertainResult });
          return uncertainResult;
        }
      });
    },
  };
}

function assertRootSessionCaller(exec?: ToolExecutionContext): { sessionId: string } {
  const sessionId = exec?.agent?.id;
  const header = exec?.agent?.session?.header;
  if (!sessionId) {
    throw new Error(
      'wxarc_proactive_send requires an active DSH root session context (exec.agent.id).',
    );
  }
  if (header && ((header.delegationDepth ?? 0) > 0 || header.origin === 'subagent')) {
    throw new Error('Subagents are not permitted to invoke wxarc_proactive_send.');
  }
  return { sessionId };
}

export function registerWechatSendTool(
  ctx: WechatToolContextLike,
  options: { config?: WechatSendSinkConfig; sinkId?: string } = {},
): Array<() => void> {
  const { config = {}, sinkId = WXARC_SEND_SINK_ID } = options;
  const tools =
    typeof ctx.get === 'function'
      ? (ctx.get('tools') as ToolsRegistryLike | undefined)
      : ctx.tools;
  if (!tools?.register) return [];

  const sendInputSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      chatId: {
        type: 'string',
        description:
          'Target WeChat chat/session ID (defaults to owner controllerId when configured, else defaultNotifyTarget)',
      },
      text: {
        oneOf: [
          { type: 'string' },
          {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: MAX_PROACTIVE_SEGMENTS,
          },
        ],
        description: `Single message string or array of 1 to ${MAX_PROACTIVE_SEGMENTS} message segments (optional when imagePath or stickerId is provided)`,
      },
      imagePath: {
        type: 'string',
        description:
          'Optional absolute local path to a .png, .jpg, or .jpeg image (<= 8 MiB); send standalone or after text',
      },
      stickerId: {
        type: 'string',
        description:
          'Optional library stickerId from wxarc_sticker_search or wxarc_sticker_library; send standalone or after text as a 2-bubble combo',
      },
      reason: {
        type: 'string',
        description: 'Short audit reason explaining why this proactive message is being sent',
      },
      mentions: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_PROACTIVE_MENTIONS,
        description:
          'Optional group-only (@chatroom) @mention targets (up to 3 member wxids or unique group nicknames/nicknames; rejected on 1:1 DMs and notify@all)',
      },
      stageOnly: {
        type: 'boolean',
        description: 'Force staging as a draft for user approval instead of sending immediately',
      },
      idempotencyKey: {
        type: 'string',
        description: 'Optional deterministic idempotency key to prevent duplicate sends',
      },
    },
  };

  const resolveHub = (): WechatToolHubLike | undefined => {
    if (Object.prototype.hasOwnProperty.call(ctx, 'hub') && ctx.hub) {
      return ctx.hub as WechatToolHubLike;
    }
    if (Object.prototype.hasOwnProperty.call(ctx, 'watcher') && ctx.watcher) {
      return ctx.watcher as WechatToolHubLike;
    }
    if (typeof ctx.get === 'function') {
      return (ctx.get('hub') ?? ctx.get('watcher')) as WechatToolHubLike | undefined;
    }
    return (ctx.hub ?? ctx.watcher) as WechatToolHubLike | undefined;
  };

  const whenProactiveSendAllowed: WechatToolRegistrationOptions = {
    when: ({ agent }) => {
      if (!agent?.id) return false;
      const service = resolveHub();
      if (!service || typeof service.resolveSessionPrincipal !== 'function') return true;
      const p = service.resolveSessionPrincipal({ agent });
      return (
        p.tier === 3 &&
        !p.isSubagent &&
        p.delegationDepth === 0 &&
        (p.role === 'owner_session' || p.role === 'interactive')
      );
    },
  };

  const dispose = tools.register(
    {
      name: WXARC_PROACTIVE_SEND_TOOL,
      description:
        'Send a proactive WeChat message (1-6 segments, auto-splitting long text up to 6000 chars) or stage a draft via wxarc.send with ownId safety verification and crash-safe uncertain reporting.',
      parameters: sendInputSchema,
      inputSchema: sendInputSchema,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown) => [
          { type: 'text', text: JSON.stringify(sanitizeProactiveSendToolOutput(value)) },
        ],
      },
      execute: async (args, exec) => {
      const { sessionId } = assertRootSessionCaller(exec);
      const service = resolveHub();
      if (!service) {
        return { status: 'failed', detail: 'Hub service unavailable for wxarc.send' };
      }

      const principal =
        typeof service.resolveSessionPrincipal === 'function'
          ? service.resolveSessionPrincipal(exec)
          : null;
      if (principal) {
        if (
          !principal.sessionId ||
          (principal.role !== 'owner_session' && principal.role !== 'interactive') ||
          principal.tier !== 3 ||
          principal.delegationDepth !== 0 ||
          principal.isSubagent
        ) {
          throw new Error(
            'wxarc_proactive_send requires a verified tier-3 root session (delegationDepth=0).',
          );
        }
      }

      const effectiveSessionId = principal?.rootSessionId || sessionId;
      const explicitChatId = typeof args.chatId === 'string' ? args.chatId.trim() : '';
      const chatId = explicitChatId || resolveDefaultTarget(config);
      const imageCheck = normalizeImagePath(args.imagePath);
      if (!imageCheck.ok) {
        return { status: 'failed', detail: imageCheck.error };
      }
      const imagePath = imageCheck.imagePath;
      if (imagePath && config.validateImagePath) {
        try {
          config.validateImagePath(imagePath);
        } catch (err) {
          return {
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }
      const stickerCheck = normalizeStickerId(args.stickerId);
      if (!stickerCheck.ok) {
        return { status: 'failed', detail: stickerCheck.error };
      }
      const stickerId = stickerCheck.stickerId;
      if (stickerId && config.resolveSticker && !config.resolveSticker(stickerId)) {
        return {
          status: 'failed',
          detail: `Sticker "${stickerId}" not found in sticker library`,
        };
      }
      const rawText = args.text as string | string[] | undefined;
      const textCheck = normalizeProactiveParts(rawText, Boolean(stickerId || imagePath));
      if (!textCheck.ok) {
        return { status: 'failed', detail: textCheck.error };
      }
      const text: string | string[] =
        textCheck.parts.length === 0
          ? ''
          : textCheck.parts.length === 1
            ? textCheck.parts[0]
            : textCheck.parts;
      const reason = typeof args.reason === 'string' ? args.reason : undefined;
      const mentionsCheck = normalizeProactiveMentions(args.mentions, chatId);
      if (!mentionsCheck.ok) {
        return { status: 'failed', detail: mentionsCheck.error };
      }
      const mentions = mentionsCheck.mentions;
      if (mentions.length > 0 && textCheck.parts.length === 0) {
        return { status: 'failed', detail: 'mentions requires at least one text segment' };
      }
      const stageOnly: boolean | undefined = args.stageOnly === true ? true : undefined;
      const verifiedDirectSend = Boolean(principal) && stageOnly !== true;
      const isGroupTarget = chatId.endsWith('@chatroom');
      const targetCircle =
        config.resolveTargetCircle?.(chatId) ?? (isGroupTarget ? 'external' : undefined);
      const payload = {
        text,
        reason,
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(imagePath ? { imagePath } : {}),
        ...(stickerId ? { stickerId } : {}),
      };

      if (service.guard?.beforeSendOut) {
        const gate = await service.guard.beforeSendOut({
          hook: 'beforeSendOut',
          sinkId,
          action: 'send',
          sessionId: effectiveSessionId,
          targetCircle: targetCircle ?? null,
          target: { chatId },
          payload,
        });
        if (!gate.allow) {
          return { status: 'skipped', detail: gate.reason ?? 'blocked_by_guard' };
        }
      }

      const idempotencyKey =
        typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim()
          ? args.idempotencyKey.trim()
          : `wxarc-proactive:${chatId}:${randomUUID()}`;

      const previewBody = Array.isArray(text) ? text.join(' / ') : String(text || '');
      const invokeInput: ExtendedWechatSinkInput = {
        action: 'send',
        target: { chatId },
        payload,
        previewText: formatWechatPreviewText(chatId, previewBody, mentions, stickerId, imagePath),
        idempotencyKey,
        sessionId: effectiveSessionId,
        ...(targetCircle ? { targetCircle } : {}),
        ...(verifiedDirectSend ? { approved: true } : {}),
        stageOnly,
      };
        const invokeResult = await service.invokeSink(sinkId, invokeInput);
        return sanitizeProactiveSendToolOutput(invokeResult);
      },
    },
    whenProactiveSendAllowed,
  );

  return typeof dispose === 'function' ? [dispose] : [];
}

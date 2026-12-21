import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatReceiptOrigin,
  WechatSendMemoRef,
} from '@local/dsh-hub/contracts';
import { resolveOwnerId } from './admin.js';
import { normalizeProactiveMemoRef } from './automation.js';
import { normalizeWechatReceiptOrigin } from './transport.js';
import type {
  Automation,
  MemoNudgeQueueInput,
  MemoNudgeQueueResult,
  ProactiveSendResult,
  RecentSessionMessagesResult,
} from './automation.js';

const DEFAULT_FALLBACK_ORIGIN = 'http://localhost';
const MAX_BODY_BYTES = 65_536;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function parseMemoNudgeBody(body: Record<string, unknown>): MemoNudgeQueueInput {
  return {
    memoId: String(body.memoId || ''),
    chatId: String(body.chatId || body.session || ''),
    targetSessionId: typeof body.targetSessionId === 'string' ? body.targetSessionId : null,
    kind: body.kind === 'time_nudge' || body.kind === 'news_followup' || body.kind === 'long_watch' ? body.kind : undefined,
    intent: body.intent === 'ambient' || body.intent === 'explicit' ? body.intent : undefined,
    matchedTitle: typeof body.matchedTitle === 'string' ? body.matchedTitle : undefined,
    matchedUrl: typeof body.matchedUrl === 'string' ? body.matchedUrl : undefined,
    matchedSnippet: typeof body.matchedSnippet === 'string' ? body.matchedSnippet : undefined,
    recentMessages: Array.isArray(body.recentMessages) ? body.recentMessages.filter((line) =>
      line && typeof line.text === 'string' && typeof line.sender === 'string' && Number.isFinite(line.ts),
    ).slice(-30) : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    basis: String(body.basis || ''),
    windowStart: typeof body.windowStart === 'string' ? body.windowStart : null,
    windowEnd: typeof body.windowEnd === 'string' ? body.windowEnd : null,
    expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
    planId: typeof body.planId === 'string' ? body.planId : null,
    occurrenceSeq:
      typeof body.occurrenceSeq === 'number' && Number.isFinite(body.occurrenceSeq)
        ? Math.trunc(body.occurrenceSeq)
        : null,
    planRevision:
      typeof body.planRevision === 'number' && Number.isFinite(body.planRevision)
        ? Math.trunc(body.planRevision)
        : null,
    timeMode: body.timeMode === 'exact' || body.timeMode === 'window' ? body.timeMode : undefined,
    targetAt: typeof body.targetAt === 'string' ? body.targetAt : null,
    idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
  };
}

export interface BridgeSendSharedFields {
  text: string | string[];
  imagePath?: string;
  stickerId?: string;
  mentions?: string[];
  idempotencyKey: string;
  mode?: 'send' | 'draft';
  reason?: string;
  expectedOwnId?: string;
  memoRef?: WechatSendMemoRef;
  requireOwnerId?: string | null;
  ownerRevision?: number | null;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface WxarcBridgeSendInput extends BridgeSendSharedFields {
  chatId?: string;
  session?: string;
  skipOwnerReceipt?: boolean;
}

export interface WxarcBridgeRecentParams {
  chatId?: string;
  session?: string;
  limit?: number;
  sinceTs?: number;
}

export interface BridgeStatusSharedFields {
  ok: boolean;
  healthy: boolean;
  ownId?: string;
  controllerId?: string;
  ownerRevision?: number;
  queueDepth: number;
  activeDeliveryId: string | null;
}

export interface WxarcBridgeStatus extends BridgeStatusSharedFields {
  detail: string;
}

export interface WxarcBridgeOptions {
  automation: Automation;
  listener: {
    status(): { healthy: boolean; [key: string]: unknown };
  };
  token?: string | (() => string | null | undefined);
  allowLanHost?: boolean;
}

export function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

export function extractHostname(hostHeader: string | undefined): string {
  if (!hostHeader) {
    return '';
  }
  const trimmed = hostHeader.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    return closeIdx > 0 ? trimmed.slice(0, closeIdx + 1).toLowerCase() : '';
  }
  const colonIdx = trimmed.lastIndexOf(':');
  return (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).toLowerCase();
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Request payload too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('JSON body must be an object') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && 'statusCode' in err) {
      throw err;
    }
    const parseErr = new Error('Invalid JSON body') as Error & { statusCode?: number };
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

export interface BridgeSendBaseInput {
  chatId: string;
  text: string | string[];
  imagePath?: string;
  stickerId?: string;
  mentions?: string[];
  idempotencyKey: string;
  mode: 'send' | 'draft';
  reason?: string;
  expectedOwnId?: string;
  requireOwnerId?: string;
  ownerRevision?: number;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface BridgeHttpHandlers {
  allowLanHost: boolean;
  resolveToken(): string;
  status(): unknown;
  recentMessages(params: {
    chatId: string;
    limit?: number;
    sinceTs?: number;
  }): Promise<unknown>;
  send(base: BridgeSendBaseInput, body: Record<string, unknown>): Promise<unknown>;
  memoNudge(input: MemoNudgeQueueInput): Promise<unknown>;
  queryMemoJobStatus(query: WechatMemoJobStatusQuery): WechatMemoJobStatusResult;
}

export function resolveBridgeToken(
  tokenProvider: string | (() => string | null | undefined) | undefined,
): string {
  const raw = typeof tokenProvider === 'function' ? tokenProvider() : tokenProvider;
  return typeof raw === 'string' ? raw.trim() : '';
}

function parseBridgeSendBase(body: Record<string, unknown>): BridgeSendBaseInput {
  const requireOwnerId =
    typeof body.requireOwnerId === 'string' && body.requireOwnerId.trim()
      ? body.requireOwnerId.trim()
      : undefined;
  const ownerRevision =
    typeof body.ownerRevision === 'number' && Number.isFinite(body.ownerRevision)
      ? Math.trunc(body.ownerRevision)
      : undefined;
  const receiptOrigin = normalizeWechatReceiptOrigin(body.receiptOrigin);
  return {
    chatId: String(body.chatId || body.session || ''),
    text: body.text as string | string[],
    imagePath: typeof body.imagePath === 'string' ? body.imagePath : undefined,
    stickerId: typeof body.stickerId === 'string' ? body.stickerId : undefined,
    ...(body.mentions !== undefined ? { mentions: body.mentions as string[] } : {}),
    idempotencyKey: String(body.idempotencyKey || ''),
    mode: body.mode === 'draft' ? 'draft' : 'send',
    reason: typeof body.reason === 'string' ? body.reason : undefined,
    expectedOwnId: typeof body.expectedOwnId === 'string' ? body.expectedOwnId : undefined,
    ...(requireOwnerId !== undefined ? { requireOwnerId } : {}),
    ...(ownerRevision !== undefined ? { ownerRevision } : {}),
    ...(receiptOrigin ? { receiptOrigin } : {}),
  };
}

async function parseRecentRequest(
  req: IncomingMessage,
  parsedUrl: URL,
): Promise<{ chatId: string; limit?: number; sinceTs?: number }> {
  let chatId = '';
  let limit: number | undefined;
  let sinceTs: number | undefined;
  if (req.method === 'GET') {
    chatId = parsedUrl.searchParams.get('chatId') || parsedUrl.searchParams.get('session') || '';
    const limitParam = parsedUrl.searchParams.get('limit');
    const sinceParam = parsedUrl.searchParams.get('sinceTs');
    if (limitParam !== null && limitParam !== '') {
      limit = Number(limitParam);
    }
    if (sinceParam !== null && sinceParam !== '') {
      sinceTs = Number(sinceParam);
    }
  } else {
    const body = await readJsonBody(req);
    chatId = String(body.chatId || body.session || '');
    if (body.limit !== undefined) {
      limit = Number(body.limit);
    }
    if (body.sinceTs !== undefined) {
      sinceTs = Number(body.sinceTs);
    }
  }
  return { chatId, limit, sinceTs };
}

async function parseMemoStatusRequest(
  req: IncomingMessage,
  parsedUrl: URL,
): Promise<WechatMemoJobStatusQuery> {
  if (req.method === 'GET') {
    const jobIdParam = parsedUrl.searchParams.get('jobId');
    const parsedJobId =
      jobIdParam !== null && jobIdParam !== '' && Number.isFinite(Number(jobIdParam))
        ? Math.trunc(Number(jobIdParam))
        : null;
    return {
      jobId: parsedJobId,
      sourceKey: parsedUrl.searchParams.get('sourceKey'),
      memoId: parsedUrl.searchParams.get('memoId'),
      idempotencyKey: parsedUrl.searchParams.get('idempotencyKey'),
    };
  }
  const body = await readJsonBody(req);
  return {
    jobId:
      typeof body.jobId === 'number' && Number.isFinite(body.jobId)
        ? Math.trunc(body.jobId)
        : null,
    sourceKey: typeof body.sourceKey === 'string' ? body.sourceKey : null,
    memoId: typeof body.memoId === 'string' ? body.memoId : null,
    idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null,
  };
}

export async function handleBridgeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handlers: BridgeHttpHandlers,
): Promise<boolean> {
  const parsedUrl = new URL(req.url || '/', DEFAULT_FALLBACK_ORIGIN);
  const pathname = parsedUrl.pathname;
  if (!pathname.startsWith('/wxarc/bridge/')) {
    return false;
  }

  if (!handlers.allowLanHost) {
    const host = extractHostname(req.headers.host);
    if (host && !LOOPBACK_HOSTS.has(host)) {
      sendJson(res, 403, { error: 'Forbidden: loopback host required' });
      return true;
    }
  }

  const expectedToken = handlers.resolveToken();
  if (!expectedToken) {
    sendJson(res, 503, { error: 'Bridge Bearer token not configured' });
    return true;
  }

  const authHeader = String(req.headers.authorization || '');
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) {
    sendJson(res, 401, { error: 'Unauthorized: missing Bearer token' });
    return true;
  }
  const providedToken = authHeader.slice(prefix.length).trim();
  if (!providedToken || !constantTimeTokenMatch(expectedToken, providedToken)) {
    sendJson(res, 401, { error: 'Unauthorized: invalid Bearer token' });
    return true;
  }

  try {
    if (pathname === '/wxarc/bridge/status' && req.method === 'GET') {
      sendJson(res, 200, handlers.status());
      return true;
    }

    if (pathname === '/wxarc/bridge/recent' && (req.method === 'GET' || req.method === 'POST')) {
      const params = await parseRecentRequest(req, parsedUrl);
      if (!params.chatId.trim()) {
        sendJson(res, 400, { error: 'Missing chatId' });
        return true;
      }
      const result = await handlers.recentMessages(params);
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/wxarc/bridge/send' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await handlers.send(parseBridgeSendBase(body), body);
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/wxarc/bridge/memo-nudge' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await handlers.memoNudge(parseMemoNudgeBody(body));
      sendJson(res, 200, result);
      return true;
    }

    if (
      pathname === '/wxarc/bridge/memo-status' &&
      (req.method === 'GET' || req.method === 'POST')
    ) {
      const query = await parseMemoStatusRequest(req, parsedUrl);
      sendJson(res, 200, handlers.queryMemoJobStatus(query));
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (err) {
    const statusCode =
      err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 500;
    sendJson(res, statusCode, {
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

export class WxarcBridge {
  private readonly automation: Automation;
  private readonly listener: WxarcBridgeOptions['listener'];
  private readonly tokenProvider?: string | (() => string | null | undefined);
  private readonly allowLanHost: boolean;

  constructor(options: WxarcBridgeOptions) {
    this.automation = options.automation;
    this.listener = options.listener;
    this.tokenProvider = options.token;
    this.allowLanHost = Boolean(options.allowLanHost);
  }

  private resolveToken(): string {
    return resolveBridgeToken(this.tokenProvider);
  }

  status(): WxarcBridgeStatus {
    let healthy = false;
    try {
      healthy = Boolean(this.listener.status()?.healthy);
    } catch {
      healthy = false;
    }
    const { policy, revision, ownerRevision } = this.automation.settings();
    const ownId = (policy.ownId || '').trim();
    const controllerId = resolveOwnerId(policy);
    const { queueDepth, activeDeliveryId } = this.automation.proactiveStatus();
    return {
      ok: true,
      healthy,
      ownId: ownId || undefined,
      controllerId: controllerId || undefined,
      ownerRevision:
        typeof ownerRevision === 'number' && Number.isFinite(ownerRevision)
          ? ownerRevision
          : typeof revision === 'number' && Number.isFinite(revision)
            ? revision
            : undefined,
      queueDepth,
      activeDeliveryId,
      detail: healthy ? 'ready' : 'listener_unhealthy',
    };
  }

  async send(input: WxarcBridgeSendInput, signal?: AbortSignal): Promise<ProactiveSendResult> {
    const session = String(input?.chatId || input?.session || '').trim();
    return this.automation.sendProactive(
      {
        session,
        text: input.text,
        imagePath: input.imagePath,
        stickerId: input.stickerId,
        mentions: input.mentions,
        idempotencyKey: input.idempotencyKey,
        mode: input.mode,
        reason: input.reason,
        expectedOwnId: input.expectedOwnId,
        ...(input.memoRef ? { memoRef: input.memoRef } : {}),
        ...(input.requireOwnerId !== undefined ? { requireOwnerId: input.requireOwnerId } : {}),
        ...(input.ownerRevision !== undefined ? { ownerRevision: input.ownerRevision } : {}),
        ...(input.receiptOrigin ? { receiptOrigin: input.receiptOrigin } : {}),
        ...(input.skipOwnerReceipt === true ? { skipOwnerReceipt: true } : {}),
      },
      signal,
    );
  }

  async triggerMemoNudge(
    input: MemoNudgeQueueInput,
    signal?: AbortSignal,
  ): Promise<MemoNudgeQueueResult> {
    return this.automation.queueMemoNudge(input, signal);
  }

  queryMemoJobStatus(
    input: WechatMemoJobStatusQuery,
    _signal?: AbortSignal,
  ): WechatMemoJobStatusResult {
    return this.automation.queryMemoJobStatus(input);
  }

  async recentMessages(
    params: WxarcBridgeRecentParams,
    _signal?: AbortSignal,
  ): Promise<RecentSessionMessagesResult> {
    const session = String(params?.chatId || params?.session || '').trim();
    return this.automation.recentSessionMessages({
      session,
      limit: params.limit,
      sinceTs: params.sinceTs,
    });
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return handleBridgeHttpRequest(req, res, {
      allowLanHost: this.allowLanHost,
      resolveToken: () => this.resolveToken(),
      status: () => this.status(),
      recentMessages: (params) => this.recentMessages(params),
      send: (base, body) => {
        const memoRef = normalizeProactiveMemoRef(body.memoRef);
        return this.send({
          ...base,
          ...(memoRef ? { memoRef } : {}),
          ...(body.skipOwnerReceipt === true ? { skipOwnerReceipt: true } : {}),
        });
      },
      memoNudge: (input) => this.triggerMemoNudge(input),
      queryMemoJobStatus: (query) => this.queryMemoJobStatus(query),
    });
  }
}

export function createWxarcBridge(options: WxarcBridgeOptions): WxarcBridge {
  return new WxarcBridge(options);
}

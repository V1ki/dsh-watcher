import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply as applyHub } from '@local/dsh-hub';
import type { ToolExecutionContext, WechatTransport } from '@local/dsh-hub/contracts';
import {
  Automation,
  Store,
  createWechatTransport,
  createWxarcBridge,
} from '@local/dsh-connector-wxarc';
import { createRouterRuntime, openRouterDb } from '@local/dsh-router';
import type { MemoLogger } from '@local/dsh-trigger-memo';

export const OWNER_ID = 'wxid_owner';
export const BOT_ID = 'wxid_bot';

export function createSilentLogger(): MemoLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
}

export function makeExec(sessionId: string): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        header: {
          delegationDepth: 0,
        },
      },
    },
  };
}

export function extractInjectText(raw: unknown): string {
  const parts = (raw as { content?: Array<{ text?: string }> } | null | undefined)?.content;
  return Array.isArray(parts) ? parts.map((part) => part.text ?? '').join('\n') : '';
}

export function createStubPersonas(name = '测试人格') {
  return {
    context: () => ({
      id: 'p1',
      name,
      kind: 'double',
      definition: '',
      work: '',
      character: '',
      style: '',
      learning: false,
      memory: [],
    }),
    get: () => ({ id: 'p1', name, revision: 1 }),
    ready: () => ({ id: 'p1', name, revision: 1 }),
    remember: () => {},
    defaultId: () => 'p1',
  };
}

export type CommitCallback = { onBeforeClick?: () => void };

export interface CommitHandle {
  (signal?: AbortSignal, cb?: CommitCallback): Promise<{ confirmed: boolean; detail: string }>;
  supportsBeforeClickCallback: true;
  discard: () => Promise<void>;
}

export interface ClickControllerOptions {
  onBeforeClick?: (session: string, text: string) => void;
  onDiscard?: (text: string) => void;
  confirmResult?: (session: string, text: string) => { confirmed: boolean; detail: string };
}

export interface ClickController {
  getCount: () => number;
  armPause: () => Promise<void>;
  release: () => void;
  commitHandle: (
    session?: string,
    text?: string,
    extraBeforeClick?: () => void,
  ) => CommitHandle;
}

export function createClickController(options: ClickControllerOptions = {}): ClickController {
  let clickCount = 0;
  let pauseNextClick = false;
  let clickPausedResolve: (() => void) | null = null;
  const clickGate: { release?: () => void } = {};

  const armPause = (): Promise<void> => {
    pauseNextClick = true;
    return new Promise<void>((resolve) => {
      clickPausedResolve = resolve;
    });
  };

  const release = (): void => {
    clickGate.release?.();
    clickGate.release = undefined;
  };

  const commitHandle = (
    session = '',
    text = '',
    extraBeforeClick?: () => void,
  ): CommitHandle => {
    const fn = (async (_signal?: AbortSignal, cb?: CommitCallback) => {
      cb?.onBeforeClick?.();
      clickCount += 1;
      options.onBeforeClick?.(session, text);
      extraBeforeClick?.();
      if (pauseNextClick) {
        pauseNextClick = false;
        const notify = clickPausedResolve;
        clickPausedResolve = null;
        notify?.();
        await new Promise<void>((resolve) => {
          clickGate.release = resolve;
        });
      }
      return options.confirmResult?.(session, text) ?? { confirmed: true, detail: 'ok' };
    }) as CommitHandle;
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      options.onDiscard?.(text);
    };
    return fn;
  };

  return {
    getCount: () => clickCount,
    armPause,
    release,
    commitHandle,
  };
}

export interface ResponseGate {
  arm: (count?: number) => Promise<void>;
  releaseOne: () => void;
  releaseAll: () => void;
  maybeHold: () => Promise<void>;
}

export function createResponseGate(): ResponseGate {
  let holdRemaining = 0;
  let onHoldReached: (() => void) | null = null;
  const heldGates: Array<{ release: () => void }> = [];

  const arm = (count = 1): Promise<void> => {
    holdRemaining = count;
    return new Promise<void>((resolve) => {
      onHoldReached = resolve;
    });
  };

  const releaseOne = (): void => {
    const gate = heldGates.shift();
    gate?.release();
  };

  const releaseAll = (): void => {
    while (heldGates.length > 0) {
      heldGates.shift()?.release();
    }
  };

  const maybeHold = async (): Promise<void> => {
    if (holdRemaining <= 0) return;
    holdRemaining -= 1;
    const gate: { release: () => void } = { release: () => {} };
    const wait = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    heldGates.push(gate);
    const notify = onHoldReached;
    onHoldReached = null;
    notify?.();
    await wait;
  };

  return {
    arm,
    releaseOne,
    releaseAll,
    maybeHold,
  };
}

export type WxBridgeInstance = ReturnType<typeof createWxarcBridge>;
export type HubInstance = ReturnType<typeof applyHub>;
export type RouterDbInstance = ReturnType<typeof openRouterDb>;
export type RouterRuntimeInstance = ReturnType<typeof createRouterRuntime>;
export type CreateWechatTransportOptions = NonNullable<
  Parameters<typeof createWechatTransport>[0]
>;
export type FetchImpl = NonNullable<CreateWechatTransportOptions['fetchImpl']>;

export interface MockHttpBridgeFetchOptions {
  forwardMemoRef?: boolean;
  forwardOwnerPin?: boolean;
  forwardReceiptOrigin?: boolean;
  preserveMode?: boolean;
  onAfterSend?: () => Promise<void> | void;
}

export function createMockHttpBridgeFetch(
  wxBridge: WxBridgeInstance,
  options: MockHttpBridgeFetchOptions = {},
): FetchImpl {
  return async (url, init) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/wxarc/bridge/status')) {
      const st = await wxBridge.status();
      return new Response(JSON.stringify(st), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const sendInput: Parameters<WxBridgeInstance['send']>[0] = {
      chatId: String(payload.chatId || ''),
      text: payload.text as string | string[],
      idempotencyKey: String(payload.idempotencyKey || ''),
      mode: options.preserveMode && payload.mode === 'draft' ? 'draft' : 'send',
      reason: typeof payload.reason === 'string' ? payload.reason : undefined,
      skipOwnerReceipt: payload.skipOwnerReceipt === true,
      ...(options.forwardMemoRef && payload.memoRef
        ? { memoRef: payload.memoRef as Parameters<WxBridgeInstance['send']>[0]['memoRef'] }
        : {}),
      ...(options.forwardOwnerPin && typeof payload.requireOwnerId === 'string'
        ? { requireOwnerId: payload.requireOwnerId }
        : {}),
      ...(options.forwardOwnerPin && typeof payload.ownerRevision === 'number'
        ? { ownerRevision: payload.ownerRevision }
        : {}),
      ...(options.forwardReceiptOrigin && payload.receiptOrigin
        ? {
            receiptOrigin: payload.receiptOrigin as Parameters<
              WxBridgeInstance['send']
            >[0]['receiptOrigin'],
          }
        : {}),
    };
    const res = await wxBridge.send(sendInput);
    if (options.onAfterSend) {
      await options.onAfterSend();
    }
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

export interface RawHttpBridgeFetchOptions {
  host?: string;
  onBeforeSend?: () => Promise<void> | void;
  shouldThrowSend?: () => boolean;
}

export function createRawHttpBridgeFetch(
  wxBridge: WxBridgeInstance,
  token: string,
  options: RawHttpBridgeFetchOptions = {},
): FetchImpl {
  const host = options.host ?? '127.0.0.1:18799';
  return async (url, init) => {
    const parsed = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (parsed.pathname === '/wxarc/bridge/send' && options.shouldThrowSend?.()) {
      throw new Error('simulated_http_send_throw');
    }
    if (parsed.pathname === '/wxarc/bridge/send' && options.onBeforeSend) {
      await options.onBeforeSend();
    }
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const chunks = rawBody ? [Buffer.from(rawBody, 'utf8')] : [];
    const fakeReq = {
      url: `${parsed.pathname}${parsed.search}`,
      method,
      headers: {
        host,
        authorization: `Bearer ${token}`,
      },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          yield chunk;
        }
      },
    } as unknown as Parameters<WxBridgeInstance['handleHttpRequest']>[0];
    let statusCode = 200;
    let responseBody = '';
    let writableEnded = false;
    const fakeRes = {
      get writableEnded() {
        return writableEnded;
      },
      writeHead(code: number) {
        statusCode = code;
      },
      end(body?: string | Buffer) {
        responseBody = typeof body === 'string' ? body : body ? body.toString('utf8') : '';
        writableEnded = true;
      },
    } as unknown as Parameters<WxBridgeInstance['handleHttpRequest']>[1];
    await wxBridge.handleHttpRequest(fakeReq, fakeRes);
    return new Response(responseBody, {
      status: statusCode,
      headers: { 'content-type': 'application/json' },
    });
  };
}

export interface ReceiptTestEnvOptions {
  tempPrefix: string;
  controllerId: string;
  now?: () => number;
  personaName?: string;
  proactiveRetryDelaysMs?: number[];
  omitWechatRoot?: boolean;
  silentLogger?: boolean;
  wireMemoEligibility?: boolean;
  wireMemoOutcomeReporter?: boolean;
  routeGroupBySuffix?: boolean;
  bridgeToken?: string;
  wireReceiptHooks?: boolean;
  wireReceiptCapture?: boolean;
  wireReceiptRelease?: boolean;
  prepare?: (job: Record<string, unknown>, env: { click: ClickController }) => Promise<CommitHandle>;
  clickOptions?: ClickControllerOptions;
}

export interface ReceiptTestEnv {
  rootDir: string;
  wxDir: string;
  routerHome: string;
  hub: HubInstance;
  routerDb: RouterDbInstance;
  wxStore: Store;
  auto: Automation;
  wxBridge: WxBridgeInstance;
  click: ClickController;
  setController: (controllerId: string) => void;
  makeCordisTransport: (options?: { viaCtxGet?: boolean }) => WechatTransport;
  makeHttpTransport: (options: {
    token: string;
    remoteBaseUrl?: string;
    raw?: boolean;
    mockOptions?: MockHttpBridgeFetchOptions;
    rawOptions?: RawHttpBridgeFetchOptions;
  }) => WechatTransport;
  cleanup: (router?: RouterRuntimeInstance | null) => Promise<void>;
}

export function createReceiptTestEnv(options: ReceiptTestEnvOptions): ReceiptTestEnv {
  const rootDir = mkdtempSync(join(tmpdir(), options.tempPrefix));
  const wxDir = join(rootDir, 'wxarc');
  const routerHome = join(rootDir, 'router');
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const routerDb = openRouterDb({ inMemory: true });
  const wxStore = new Store(wxDir);
  const click = createClickController(options.clickOptions);

  const auto = new Automation({
    store: wxStore as unknown as ConstructorParameters<typeof Automation>[0]['store'],
    listener: {
      status: () => ({ healthy: true }),
      ...(options.omitWechatRoot ? {} : { wechatRoot: join(rootDir, 'wxid_bot_root') }),
    },
    personas: createStubPersonas(options.personaName) as unknown as ConstructorParameters<
      typeof Automation
    >[0]['personas'],
    cua: {
      prepare: async (job: Record<string, unknown>) => {
        if (options.prepare) {
          return options.prepare(job, { click });
        }
        const session = String(
          job.session ?? (job.event as { session?: unknown } | undefined)?.session ?? '',
        );
        const text = String(
          (job.decision as { text?: unknown } | undefined)?.text ?? job.text ?? '',
        );
        return click.commitHandle(session, text);
      },
    } as unknown as ConstructorParameters<typeof Automation>[0]['cua'],
    wxarcHome: wxDir,
    ...(options.now ? { now: options.now } : {}),
    proactiveRetryDelaysMs: options.proactiveRetryDelaysMs ?? [0],
    ...(options.wireMemoEligibility
      ? {
          memoEligibilityChecker: (memoId, planId, planRevision) =>
            hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        }
      : {}),
    ...(options.wireMemoOutcomeReporter
      ? { memoDeliveryOutcomeReporter: (input) => hub.reportMemoDeliveryOutcome(input) }
      : {}),
    resolveTarget: async (ev: Record<string, unknown>) => {
      const session = String(ev.session || '');
      const isGroup = Boolean(options.routeGroupBySuffix && session.endsWith('@chatroom'));
      return {
        kind: 'text',
        sourceId: session,
        title: session,
        search: session,
        wechatId: isGroup ? '' : session,
        route: isGroup ? 'group' : 'dm',
        uniqueTitle: true,
      };
    },
    enrich: async (ev: unknown) => ev,
    identify: async (ev: unknown) => ev,
    ...(options.silentLogger === false ? {} : { logger: createSilentLogger() }),
  });

  const setController = (controllerId: string): void => {
    auto.save(
      {
        ...auto.settings().policy,
        enabled: true,
        allChats: true,
        mode: 'send',
        provider: 'test',
        model: 'test',
        ownId: BOT_ID,
        instructions: '自然简短回复',
        personaId: 'p1',
        controllerId,
      },
      auto.settings().revision,
    );
  };
  setController(options.controllerId);

  const wxBridge = createWxarcBridge({
    automation: auto,
    listener: { status: () => ({ healthy: true }) },
    ...(options.bridgeToken ? { token: options.bridgeToken } : {}),
  });

  if (options.wireReceiptHooks !== false) {
    auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
    if (options.wireReceiptCapture !== false) {
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
    }
    if (options.wireReceiptRelease !== false) {
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);
    }
  }

  const makeCordisTransport = (transportOpts?: { viaCtxGet?: boolean }): WechatTransport => {
    if (transportOpts?.viaCtxGet) {
      return createWechatTransport({
        hub,
        ctx: {
          get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined),
        } as unknown as CreateWechatTransportOptions['ctx'],
        config: { mode: 'cordis' },
      });
    }
    return createWechatTransport({
      hub,
      cordisBridge: wxBridge,
      config: { mode: 'cordis' },
    });
  };

  const makeHttpTransport = (transportOpts: {
    token: string;
    remoteBaseUrl?: string;
    raw?: boolean;
    mockOptions?: MockHttpBridgeFetchOptions;
    rawOptions?: RawHttpBridgeFetchOptions;
  }): WechatTransport => {
    const fetchImpl = transportOpts.raw
      ? createRawHttpBridgeFetch(wxBridge, transportOpts.token, transportOpts.rawOptions)
      : createMockHttpBridgeFetch(wxBridge, transportOpts.mockOptions);
    return createWechatTransport({
      hub,
      config: {
        mode: 'http',
        remoteBaseUrl: transportOpts.remoteBaseUrl ?? 'http://127.0.0.1:18799',
        bridgeToken: transportOpts.token,
      },
      fetchImpl,
    });
  };

  const cleanup = async (router?: RouterRuntimeInstance | null): Promise<void> => {
    click.release();
    router?.dispose();
    await auto.close();
    wxStore.close();
    routerDb.close();
    rmSync(rootDir, { recursive: true, force: true });
  };

  return {
    rootDir,
    wxDir,
    routerHome,
    hub,
    routerDb,
    wxStore,
    auto,
    wxBridge,
    click,
    setController,
    makeCordisTransport,
    makeHttpTransport,
    cleanup,
  };
}

export interface TestAgentRecord {
  id: string;
  session: { id: string };
  inject: (raw: unknown) => Promise<void>;
  status?: string;
  inbox?: { nextStep: unknown[]; nextTurn: unknown[] };
}

export interface InjectedSessionRegistry {
  agentsById: Map<string, TestAgentRecord>;
  createdSessions: string[];
  injectedSessions: Array<{ sessionId: string; text: string }>;
  makeAgent: (id: string) => TestAgentRecord;
  sessionController: {
    create: () => Promise<{ sessionId: string }>;
    resolveAgent: (
      sessionId: string,
    ) => Promise<{ agent: TestAgentRecord } | { error: { code: string } }>;
  };
}

export function createInjectedSessionRegistry(
  prefix: string,
  options: {
    fixedSessionId?: string;
    separator?: string;
    includeIdleInbox?: boolean;
    onInject?: (sessionId: string, text: string) => Promise<void> | void;
  } = {},
): InjectedSessionRegistry {
  let sessionSeq = 0;
  const separator = options.separator ?? '-';
  const agentsById = new Map<string, TestAgentRecord>();
  const createdSessions: string[] = [];
  const injectedSessions: Array<{ sessionId: string; text: string }> = [];

  const makeAgent = (id: string): TestAgentRecord => {
    const existing = agentsById.get(id);
    if (existing) return existing;
    const agent: TestAgentRecord = {
      id,
      session: { id },
      ...(options.includeIdleInbox
        ? { status: 'idle', inbox: { nextStep: [], nextTurn: [] } }
        : {}),
      inject: async (raw: unknown) => {
        const text = extractInjectText(raw);
        await options.onInject?.(id, text);
        injectedSessions.push({ sessionId: id, text });
      },
    };
    agentsById.set(id, agent);
    return agent;
  };

  const sessionController = {
    create: async () => {
      sessionSeq += 1;
      const id = options.fixedSessionId ?? `${prefix}${separator}${sessionSeq}`;
      createdSessions.push(id);
      makeAgent(id);
      return { sessionId: id };
    },
    resolveAgent: async (sessionId: string) => {
      const agent = agentsById.get(sessionId);
      return agent ? { agent } : { error: { code: 'session/not-found' } };
    },
  };

  return {
    agentsById,
    createdSessions,
    injectedSessions,
    makeAgent,
    sessionController,
  };
}

export function createTestRouterDecision(
  routerDb: RouterDbInstance,
  nowIso: string,
  overrides: Partial<Parameters<RouterDbInstance['upsertDecision']>[0]> &
    Pick<Parameters<RouterDbInstance['upsertDecision']>[0], 'id' | 'threadKey' | 'summary'>,
) {
  return routerDb.upsertDecision({
    inboxId: `inb-${overrides.id}`,
    eventId: `ev-${overrides.id}`,
    source: 'github',
    actor: 'alice',
    eventType: 'github.issue.updated',
    eventOccurredAt: nowIso,
    level: 'prepare',
    reason: 'test',
    question: null,
    options: [],
    recommendedIndex: null,
    answeredOption: null,
    status: 'notified',
    destination: 'wechat',
    workerSessionId: null,
    subscriptionId: null,
    triageRestored: false,
    rawUrl: null,
    trustLevel: 'owner',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  });
}

export function createTestDeferredNotification(
  routerDb: RouterDbInstance,
  nowIso: string,
  dueAt: string,
  overrides: Partial<Parameters<RouterDbInstance['upsertNotification']>[0]> &
    Pick<
      Parameters<RouterDbInstance['upsertNotification']>[0],
      'id' | 'decisionId' | 'title' | 'summary'
    >,
) {
  return routerDb.upsertNotification({
    channel: 'defer',
    target: 'web',
    reason: 'deferred',
    rawUrl: null,
    status: 'deferred',
    dueAt,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  });
}

export function evictReceiptCaptures(
  router: RouterRuntimeInstance,
  prefix: string,
  count = 515,
): void {
  for (let i = 0; i < count; i += 1) {
    const capture = router.ownerSession.captureAndPinReceiptBinding(`${prefix}-${i}`);
    router.ownerSession.releaseReceiptCapture(capture.captureToken);
  }
}

export const AWAY_WECHAT_POLICY = {
  enabled: true,
  presenceMode: 'away' as const,
  workHoursDest: 'wechat' as const,
  offHoursDest: 'wechat' as const,
  quietHoursEnabled: false,
};

export interface SimpleRouterOptions {
  workspaceId: string;
  now?: () => Date;
  ownerDebounceMs?: number;
  awayWechatPolicy?: boolean;
  includeAgents?: boolean;
  customCtx?: Parameters<typeof createRouterRuntime>[0]['ctx'];
}

export function createSimpleRouterRuntime(
  env: Pick<ReceiptTestEnv, 'hub' | 'routerDb' | 'routerHome'>,
  registry: Pick<InjectedSessionRegistry, 'agentsById' | 'sessionController'>,
  options: SimpleRouterOptions,
): RouterRuntimeInstance {
  return createRouterRuntime({
    hub: env.hub,
    db: env.routerDb,
    homeDir: env.routerHome,
    llm: null,
    ownerDebounceMs: options.ownerDebounceMs ?? 0,
    ...(options.now ? { now: options.now } : {}),
    ...(options.awayWechatPolicy ? { initialPolicy: AWAY_WECHAT_POLICY } : {}),
    ctx:
      options.customCtx ??
      ({
        on: () => () => {},
        workspaceController: {
          create: async () => ({ workspace: { workspaceId: options.workspaceId } }),
        },
        sessionController: registry.sessionController,
        ...(options.includeAgents
          ? {
              agents: {
                withoutInitiator: <T>(fn: () => T): T => fn(),
                get: (id: string) => registry.agentsById.get(id),
              },
            }
          : {}),
      } as unknown as Parameters<typeof createRouterRuntime>[0]['ctx']),
  });
}

export function clearOwnerSessionBinding(
  router: RouterRuntimeInstance,
  sessionId?: string,
): void {
  (
    router.ownerSession as unknown as {
      clearOwnerSessionBinding: (id?: string) => void;
    }
  ).clearOwnerSessionBinding(sessionId);
}

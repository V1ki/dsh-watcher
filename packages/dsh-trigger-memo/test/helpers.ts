import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import type {
  HubOwnerAlertInput,
  HubService,
  NormalizedEvent,
  WechatAtmosphere,
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatMemoNudgeInput,
  WechatMemoNudgeResult,
  WechatSendInput,
  WechatTransport,
} from '@local/dsh-hub/contracts';
import type { MemoLogger, ToolExecutionContext } from '../src/index.js';

export interface PlanTestHarnessOptions {
  atmosphere?: Partial<WechatAtmosphere>;
  atmosphereHandler?: (
    params: {
      chatId: string;
      sinceMinutes?: number;
      limit?: number;
      quietThresholdSeconds?: number;
    },
    signal?: AbortSignal,
  ) => Promise<WechatAtmosphere>;
  nudgeHandler?: (
    input: WechatMemoNudgeInput,
    signal?: AbortSignal,
  ) => Promise<WechatMemoNudgeResult>;
  jobStatusHandler?: (
    input: WechatMemoJobStatusQuery,
    signal?: AbortSignal,
  ) => Promise<WechatMemoJobStatusResult | null>;
  ownerAlertHandler?: (alert: HubOwnerAlertInput) => Promise<boolean> | boolean;
}

export function createSilentLogger(): MemoLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
}

export function createPlanTestHarness(opts: PlanTestHarnessOptions = {}) {
  const db = openHubDb({ inMemory: true });
  const ingested: NormalizedEvent[] = [];
  const nudges: WechatMemoNudgeInput[] = [];
  const alerts: HubOwnerAlertInput[] = [];

  let atmosphere: WechatAtmosphere = {
    chatId: 'group@chatroom',
    healthy: true,
    paused: false,
    messageCount: 0,
    lastMessageAt: null,
    lastHumanMessageAt: null,
    secondsSinceLastMessage: 3600,
    ownSpokeSince: false,
    quiet: true,
    recentMessages: [],
    ...opts.atmosphere,
  };

  let nudgeHandler =
    opts.nudgeHandler ??
    (async (input: WechatMemoNudgeInput): Promise<WechatMemoNudgeResult> => ({
      status: 'queued',
      sessionId: input.targetSessionId ?? undefined,
    }));
  let atmosphereHandler = opts.atmosphereHandler;
  let jobStatusHandler = opts.jobStatusHandler;
  const jobStatusQueries: WechatMemoJobStatusQuery[] = [];
  const sentInputs: WechatSendInput[] = [];
  let ownerRevision: number | undefined;

  const transport: WechatTransport = {
    async send(input) {
      sentInputs.push(input);
      return { status: 'sent', deliveryId: 'del_1' };
    },
    async triggerMemoNudge(input, signal) {
      nudges.push(input);
      return nudgeHandler(input, signal);
    },
    async queryMemoJobStatus(input, signal) {
      jobStatusQueries.push(input);
      if (jobStatusHandler) {
        return jobStatusHandler(input, signal);
      }
      return { found: false };
    },
    async recentMessages() {
      return atmosphere.recentMessages;
    },
    async getAtmosphere(params, signal) {
      if (atmosphereHandler) {
        return atmosphereHandler(params, signal);
      }
      return { ...atmosphere, chatId: params.chatId };
    },
    async status() {
      return {
        ok: true,
        mode: 'cordis',
        healthy: true,
        controllerId: 'wxid_owner',
        ...(ownerRevision !== undefined ? { ownerRevision } : {}),
      };
    },
  };

  const hub = createHubService(undefined, {
    db,
    guard: createDoorGuard(),
    wardrobe: null,
  });
  hub.registerWechatTransport(transport);
  hub.registerOwnerAlertHandler(
    opts.ownerAlertHandler ??
      ((alert) => {
        alerts.push(alert);
        return true;
      }),
  );

  const baseIngest = hub.ingest.bind(hub);
  (hub as unknown as { ingest: HubService['ingest'] }).ingest = async (event) => {
    ingested.push(event);
    return baseIngest(event);
  };

  return {
    db,
    hub,
    ingested,
    nudges,
    alerts,
    jobStatusQueries,
    sentInputs,
    setOwnerRevision(next?: number) {
      ownerRevision = next;
    },
    setAtmosphere(next: Partial<WechatAtmosphere>) {
      atmosphere = { ...atmosphere, ...next };
    },
    setAtmosphereHandler(
      fn?: (
        params: {
          chatId: string;
          sinceMinutes?: number;
          limit?: number;
          quietThresholdSeconds?: number;
        },
        signal?: AbortSignal,
      ) => Promise<WechatAtmosphere>,
    ) {
      atmosphereHandler = fn;
    },
    setJobStatusHandler(
      fn?: (
        input: WechatMemoJobStatusQuery,
        signal?: AbortSignal,
      ) => Promise<WechatMemoJobStatusResult | null>,
    ) {
      jobStatusHandler = fn;
    },
    setNudgeHandler(
      fn: (input: WechatMemoNudgeInput, signal?: AbortSignal) => Promise<WechatMemoNudgeResult>,
    ) {
      nudgeHandler = fn;
    },
    close() {
      db.close();
    },
  };
}

export function makeExec(
  sessionId: string,
  opts: {
    delegationDepth?: number;
    origin?: string;
    parentSessionId?: string;
    rootSessionId?: string;
  } = {},
): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        header: {
          delegationDepth: opts.delegationDepth ?? 0,
          origin: opts.origin,
          parentSessionId: opts.parentSessionId,
          rootSessionId: opts.rootSessionId,
        },
      },
    },
  };
}

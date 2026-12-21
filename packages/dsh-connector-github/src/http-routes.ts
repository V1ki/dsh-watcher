import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  checkLocalOwnerRequest,
  type ConnectionGate,
  type PeerLike,
  type WebServerLike,
  type WebServerMethodRegister,
  type WebServerPrefixRegister,
} from '@local/dsh-hub';
import type {
  GitHubAdminAdapter,
  GitHubAdminConfigUpdate,
  HubService,
  PersonaWardrobe,
} from '@local/dsh-hub/contracts';

export {
  checkLocalOwnerRequest,
  type ConnectionAdmissionLike,
  type ConnectionGate,
  type OwnerGateResult,
  type PeerLike,
  type WebServerLike,
  type WebServerMethodRegister,
  type WebServerPrefixRegister,
  type WebServerRouteRegistration,
} from '@local/dsh-hub';

const LOCAL_BASE_URL = 'http://127.0.0.1';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface GitHubConnectorHttpContext {
  webServer?: WebServerLike;
  connection?: ConnectionGate;
  personaWardrobe?: PersonaWardrobe;
  hub?: HubService;
  watcher?: HubService;
  get?: (name: string) => unknown;
}

export interface GitHubConnectorHttpOptions {
  connection?: ConnectionGate;
  resolveConnection?: () => ConnectionGate | undefined;
  requireAuth?: boolean;
  getWardrobe?: () => PersonaWardrobe | null;
  maxBodyBytes?: number;
}

class HttpRouteError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface RouteResponse {
  status?: number;
  body: unknown;
}

interface RouteDef {
  method: string;
  path: string;
  handle: (req: IncomingMessage) => RouteResponse | Promise<RouteResponse>;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpRouteError(413, 'payload_too_large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpRouteError(400, 'json_object_required');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpRouteError) throw err;
    throw new HttpRouteError(400, 'invalid_json');
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function buildRoutes(
  admin: GitHubAdminAdapter,
  options: GitHubConnectorHttpOptions,
): RouteDef[] {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return [
    {
      method: 'GET',
      path: '/connector/github/config',
      handle: async () => {
        const config = await admin.getConfig();
        return { body: config };
      },
    },
    {
      method: 'PUT',
      path: '/connector/github/config',
      handle: async (req) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const updated = await admin.updateConfig(body as GitHubAdminConfigUpdate);
        return { body: updated };
      },
    },
    {
      method: 'POST',
      path: '/connector/github/token',
      handle: async (req) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const slotRaw = body.slot === undefined ? 'read' : String(body.slot);
        if (slotRaw !== 'read' && slotRaw !== 'act') {
          throw new HttpRouteError(400, 'invalid_token_slot');
        }
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!token) {
          throw new HttpRouteError(400, 'token_required');
        }
        const result = await admin.saveToken({
          slot: slotRaw,
          token,
          login: optionalString(body.login) ?? undefined,
          isBot: typeof body.isBot === 'boolean' ? body.isBot : undefined,
        });
        return {
          body: {
            ok: result.ok,
            slot: result.slot,
            savedTo: result.savedTo,
            verified: result.verified,
            authStatus: result.authStatus,
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/connector/github/app',
      handle: async (req) => {
        if (!admin.saveApp) {
          throw new HttpRouteError(501, 'github_app_unsupported');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const appId = Number(body.appId);
        if (!Number.isInteger(appId) || appId <= 0) {
          throw new HttpRouteError(400, 'invalid_app_id');
        }
        let installationId: number | undefined = undefined;
        if (body.installationId !== undefined && body.installationId !== null && body.installationId !== '') {
          const parsedInstallation = Number(body.installationId);
          if (!Number.isInteger(parsedInstallation) || parsedInstallation <= 0) {
            throw new HttpRouteError(400, 'invalid_installation_id');
          }
          installationId = parsedInstallation;
        }
        const privateKeyPem =
          typeof body.privateKeyPem === 'string' && body.privateKeyPem.trim()
            ? body.privateKeyPem
            : undefined;
        const result = await admin.saveApp({
          appId,
          slug: optionalString(body.slug) ?? undefined,
          privateKeyPem,
          installationId,
          repo: optionalString(body.repo) ?? undefined,
        });
        return {
          body: {
            ok: result.ok,
            savedTo: result.savedTo,
            verified: result.verified,
            authStatus: result.authStatus,
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/connector/github/app/verify',
      handle: async (req) => {
        if (!admin.verifyApp) {
          throw new HttpRouteError(501, 'github_app_unsupported');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const result = await admin.verifyApp({
          repo: optionalString(body.repo) ?? undefined,
        });
        return { body: result };
      },
    },
    {
      method: 'DELETE',
      path: '/connector/github/app',
      handle: async () => {
        if (!admin.deleteApp) {
          throw new HttpRouteError(501, 'github_app_unsupported');
        }
        const result = await admin.deleteApp();
        return {
          body: {
            ok: result.ok,
            authStatus: result.authStatus,
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/connector/github/poll',
      handle: async () => {
        const result = await admin.pollNow();
        return { body: { ok: true, ...result } };
      },
    },
    {
      method: 'GET',
      path: '/connector/github/events',
      handle: async () => {
        const events = admin.listRecentEvents ? await admin.listRecentEvents() : [];
        return { body: { events } };
      },
    },
    {
      method: 'GET',
      path: '/connector/github/personas',
      handle: () => {
        const wardrobe = options.getWardrobe?.() ?? null;
        const personas = wardrobe ? wardrobe.list() : [];
        return { body: { personas } };
      },
    },
  ];
}

function normalizeErrorStatus(err: unknown): { status: number; message: string } {
  if (err instanceof HttpRouteError) {
    return { status: err.status, message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return { status: 404, message };
  if (/revision|conflict/i.test(message)) return { status: 409, message };
  return { status: 400, message };
}

async function executeRoute(
  route: RouteDef,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const result = await route.handle(req);
    sendJson(res, result.status ?? 200, result.body);
  } catch (err) {
    const info = normalizeErrorStatus(err);
    sendJson(res, info.status, { error: info.message });
  }
}

export function createGitHubConnectorHttpHandler(
  admin: GitHubAdminAdapter,
  options: GitHubConnectorHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse, peer?: PeerLike) => Promise<void> {
  const routes = buildRoutes(admin, options);

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: PeerLike,
  ): Promise<void> => {
    const connection =
      peer !== undefined
        ? undefined
        : options.resolveConnection
          ? options.resolveConnection()
          : options.connection;
    const gate = await checkLocalOwnerRequest(req, connection, peer, options.requireAuth === true);
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error ?? 'forbidden' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', LOCAL_BASE_URL);

    for (const route of routes) {
      if (route.method !== method || route.path !== url.pathname) continue;
      await executeRoute(route, req, res);
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  };
}

export function mountGitHubConnectorHttpRoutes(
  ctx: GitHubConnectorHttpContext,
  admin: GitHubAdminAdapter,
  options: GitHubConnectorHttpOptions = {},
): () => void {
  const getCtxService = <T,>(key: keyof GitHubConnectorHttpContext): T | undefined =>
    typeof ctx.get === 'function'
      ? (ctx.get(key) as T | undefined)
      : (ctx[key] as T | undefined);

  const webServer = getCtxService<WebServerLike>('webServer');
  if (!webServer?.register) return () => {};

  const resolveConnection = (): ConnectionGate | undefined =>
    options.connection ?? getCtxService<ConnectionGate>('connection');

  const resolveWardrobe = (): PersonaWardrobe | null => {
    if (options.getWardrobe) return options.getWardrobe();
    const fromCtx = getCtxService<PersonaWardrobe>('personaWardrobe');
    if (fromCtx) return fromCtx;
    const bus = getCtxService<HubService>('hub') ?? getCtxService<HubService>('watcher');
    return bus?.getWardrobe?.() ?? bus?.wardrobe ?? null;
  };

  const requireAuth =
    options.requireAuth ??
    (typeof ctx.get === 'function' ||
      options.connection !== undefined ||
      ctx.connection !== undefined);

  const routeOptions: GitHubConnectorHttpOptions = {
    ...options,
    connection: undefined,
    resolveConnection,
    requireAuth,
    getWardrobe: resolveWardrobe,
  };

  if (webServer.register.length <= 1) {
    const handler = createGitHubConnectorHttpHandler(admin, routeOptions);
    const registerPrefix = (webServer.register as WebServerPrefixRegister).bind(webServer);
    const off = registerPrefix({
      kind: 'prefix',
      path: '/connector/github',
      auth: 'required',
      handler,
    });
    return typeof off === 'function' ? off : () => {};
  }

  const routes = buildRoutes(admin, routeOptions);
  const disposers: Array<() => void> = [];
  const registerMethod = (webServer.register as WebServerMethodRegister).bind(webServer);

  for (const route of routes) {
    const off = registerMethod(route.method, route.path, async (req, res) => {
      const gate = await checkLocalOwnerRequest(req, resolveConnection(), undefined, requireAuth);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error ?? 'forbidden' });
        return;
      }
      await executeRoute(route, req, res);
    });
    if (typeof off === 'function') disposers.push(off);
  }

  return () => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  };
}

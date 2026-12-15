import { existsSync } from 'node:fs';
import {
  clampNativeTimeoutMs,
  classifyNativeHelperError,
  compactNativeText,
  findLastNativeJsonRecord,
  spawnNativeHelper,
} from './native-helper-runner.js';

export interface NativeComposeMention {
  wxid: string;
  name: string;
}

export interface NativeComposeRequest {
  session: string;
  quoteServerId?: string;
  mentions?: NativeComposeMention[];
  timeoutMs?: number;
}

export type NativeComposeCode =
  | 'ok'
  | 'not_configured'
  | 'unsupported_build'
  | 'frida_unavailable'
  | 'wechat_not_running'
  | 'modal_active'
  | 'quote_not_found'
  | 'quote_already_active'
  | 'session_mismatch'
  | 'input_not_focused'
  | 'invalid_input'
  | 'timeout'
  | 'helper_error';

export interface NativeComposeResult {
  ok: boolean;
  code: NativeComposeCode | string;
  quoteApplied: boolean;
  mentionsApplied: number;
  detail?: string;
}

export interface NativeComposeConfig {
  enabled?: boolean;
  pythonPath?: string;
  helperPath?: string;
  useSudo?: boolean;
  timeoutMs?: number;
}

export type NativeComposeFn = (
  request: NativeComposeRequest,
  signal?: AbortSignal,
) => Promise<NativeComposeResult>;

export const DEFAULT_NATIVE_COMPOSE_TIMEOUT_MS = 5000;
export const NATIVE_COMPOSE_OUTER_GRACE_MS = 10000;
export const MAX_NATIVE_COMPOSE_MENTIONS = 5;

const UINT64_MAX = 18446744073709551615n;
const SERVER_ID_RE = /^[1-9]\d{0,19}$/;
const WXID_RE = /^[\w@.\-]{1,200}$/;
const FALLBACK_CODES = new Set(['not_configured', 'unsupported_build', 'frida_unavailable']);

export function isNotifyAllMention(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().replace(/^@+/, '').trim().toLowerCase() === 'notify@all';
}

export function isValidServerId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!SERVER_ID_RE.test(trimmed)) return false;
  const parsed = BigInt(trimmed);
  return parsed > 0n && parsed <= UINT64_MAX;
}

export function shouldFallbackToOcr(code: string): boolean {
  return FALLBACK_CODES.has(code);
}

function failResult(code: NativeComposeCode | string, detail?: string): NativeComposeResult {
  return {
    ok: false,
    code,
    quoteApplied: false,
    mentionsApplied: 0,
    ...(detail ? { detail } : {}),
  };
}

export function parseNativeComposeOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): NativeComposeResult {
  const parsed = findLastNativeJsonRecord(stdout);
  if (parsed) {
    const ok = parsed.ok === true;
    const code =
      typeof parsed.code === 'string' && parsed.code.trim()
        ? parsed.code.trim()
        : ok
          ? 'ok'
          : 'helper_error';
    const quoteApplied = parsed.quoteApplied === true;
    const rawMentions = parsed.mentionsApplied;
    const mentionsApplied =
      typeof rawMentions === 'number' && Number.isInteger(rawMentions) && rawMentions >= 0
        ? rawMentions
        : 0;
    const detail =
      typeof parsed.detail === 'string' && parsed.detail.trim()
        ? compactNativeText(parsed.detail)
        : undefined;
    return {
      ok,
      code,
      quoteApplied,
      mentionsApplied,
      ...(detail ? { detail } : {}),
    };
  }
  const err = classifyNativeHelperError(stderr, stdout, exitCode, 'Native compose helper');
  return failResult(err.code, err.detail);
}

function validateRequest(
  request: NativeComposeRequest,
  defaultTimeoutMs: number,
):
  | {
      ok: true;
      payload: {
        session: string;
        quoteServerId?: string;
        mentions?: NativeComposeMention[];
        timeoutMs: number;
      };
      isEmpty: boolean;
    }
  | { ok: false; result: NativeComposeResult } {
  const session = typeof request?.session === 'string' ? request.session.trim() : '';
  if (!session || session.length > 200) {
    return { ok: false, result: failResult('invalid_input', 'Missing or invalid session') };
  }
  let quoteServerId: string | undefined;
  if (request.quoteServerId !== undefined && request.quoteServerId !== '') {
    if (!isValidServerId(request.quoteServerId)) {
      return { ok: false, result: failResult('invalid_input', 'Invalid quoteServerId') };
    }
    quoteServerId = request.quoteServerId.trim();
  }
  let mentions: NativeComposeMention[] | undefined;
  if (request.mentions !== undefined) {
    if (!Array.isArray(request.mentions) || request.mentions.length > MAX_NATIVE_COMPOSE_MENTIONS) {
      return { ok: false, result: failResult('invalid_input', 'Invalid mentions list') };
    }
    const cleaned: NativeComposeMention[] = [];
    for (const item of request.mentions) {
      const wxid = typeof item?.wxid === 'string' ? item.wxid.trim() : '';
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!wxid || !WXID_RE.test(wxid) || isNotifyAllMention(wxid)) {
        return { ok: false, result: failResult('invalid_input', 'Invalid or disallowed mention wxid') };
      }
      if (!name || name.length > 200) {
        return { ok: false, result: failResult('invalid_input', 'Missing public mention name') };
      }
      cleaned.push({ wxid, name });
    }
    if (cleaned.length > 0) {
      mentions = cleaned;
    }
  }
  const timeoutMs = clampNativeTimeoutMs(
    request.timeoutMs,
    defaultTimeoutMs,
    DEFAULT_NATIVE_COMPOSE_TIMEOUT_MS,
  );
  return {
    ok: true,
    isEmpty: !quoteServerId && !mentions?.length,
    payload: {
      session,
      ...(quoteServerId ? { quoteServerId } : {}),
      ...(mentions ? { mentions } : {}),
      timeoutMs,
    },
  };
}

export function createNativeCompose(config: NativeComposeConfig = {}): NativeComposeFn {
  const enabled =
    config.enabled !== undefined
      ? Boolean(config.enabled)
      : process.env.WXARC_NATIVE_COMPOSE !== '0';
  const pythonPath = (
    config.pythonPath ||
    process.env.WXARC_NATIVE_COMPOSE_PYTHON ||
    ''
  ).trim();
  const helperPath = (
    config.helperPath ||
    process.env.WXARC_NATIVE_COMPOSE_HELPER ||
    ''
  ).trim();
  const useSudo = config.useSudo !== false;
  const defaultTimeoutMs = config.timeoutMs ?? DEFAULT_NATIVE_COMPOSE_TIMEOUT_MS;

  return async (request: NativeComposeRequest, signal?: AbortSignal): Promise<NativeComposeResult> => {
    if (!enabled) {
      return failResult('not_configured', 'Native compose disabled');
    }
    if (!pythonPath || !helperPath || !existsSync(helperPath)) {
      return failResult('not_configured', 'Native compose helper or python path missing');
    }
    const validated = validateRequest(request, defaultTimeoutMs);
    if (!validated.ok) return validated.result;
    if (validated.isEmpty) {
      return { ok: true, code: 'ok', quoteApplied: false, mentionsApplied: 0 };
    }
    if (signal?.aborted) {
      return failResult('timeout', 'Native compose aborted before start');
    }
    return spawnNativeHelper({
      pythonPath,
      helperPath,
      useSudo,
      payload: validated.payload,
      outerTimeoutMs: validated.payload.timeoutMs + NATIVE_COMPOSE_OUTER_GRACE_MS,
      abortDetail: 'Native compose wait aborted; allowing helper graceful detach',
      timeoutDetail: 'Native compose helper exceeded graceful wait window',
      signal,
      fail: failResult,
      parseOutput: parseNativeComposeOutput,
    });
  };
}

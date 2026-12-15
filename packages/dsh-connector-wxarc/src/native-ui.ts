import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  clampNativeTimeoutMs,
  classifyNativeHelperError,
  compactNativeText,
  findLastNativeJsonRecord,
  spawnNativeHelper,
} from './native-helper-runner.js';
import type { Rect } from './session-position.js';

export type NativeUiAction = 'inspect' | 'open_chat' | 'focus_input' | 'read_input' | 'clear_refer';

export type NativeUiCode =
  | 'ok'
  | 'not_configured'
  | 'invalid_input'
  | 'frida_unavailable'
  | 'wechat_not_running'
  | 'unsupported_build'
  | 'modal_active'
  | 'main_window_not_found'
  | 'unsent_draft'
  | 'session_mismatch'
  | 'timeout'
  | 'helper_error';

export interface NativeUiRequest {
  action: NativeUiAction;
  session?: string;
  expectedSession?: string;
  focus?: boolean;
  checkCurrentDraft?: boolean;
  timeoutMs?: number;
}

export interface NativeUiState {
  windowBounds: Rect | null;
  sessionWxid: string;
  chatTitle: string;
  chatCount: string;
  inputVisible: boolean;
  inputFocused: boolean;
  draftText: string;
  hasRefer: boolean;
  referText: string;
  referCloseRect: Rect | null;
  inputRect: Rect | null;
  sendButtonRect: Rect | null;
  sendButtonEnabled: boolean;
}

export interface NativeUiResult extends NativeUiState {
  ok: boolean;
  code: NativeUiCode | string;
  cleared?: boolean;
  detail?: string;
}

export interface NativeUiConfig {
  enabled?: boolean;
  pythonPath?: string;
  helperPath?: string;
  useSudo?: boolean;
  timeoutMs?: number;
}

export type NativeUiFn = (
  request: NativeUiRequest,
  signal?: AbortSignal,
) => Promise<NativeUiResult>;

export const DEFAULT_NATIVE_UI_TIMEOUT_MS = 5000;
export const NATIVE_UI_OUTER_GRACE_MS = 10000;

const VALID_ACTIONS = new Set<NativeUiAction>([
  'inspect',
  'open_chat',
  'focus_input',
  'read_input',
  'clear_refer',
]);
const SESSION_RE = /^[\w@.\-]{1,200}$/;

export function defaultNativeUiHelperPath(): string {
  return fileURLToPath(new URL('./native-ui-helper.py', import.meta.url));
}

function emptyState(): NativeUiState {
  return {
    windowBounds: null,
    sessionWxid: '',
    chatTitle: '',
    chatCount: '',
    inputVisible: false,
    inputFocused: false,
    draftText: '',
    hasRefer: false,
    referText: '',
    referCloseRect: null,
    inputRect: null,
    sendButtonRect: null,
    sendButtonEnabled: false,
  };
}

function failResult(code: NativeUiCode | string, detail?: string): NativeUiResult {
  return {
    ok: false,
    code,
    ...emptyState(),
    ...(detail ? { detail } : {}),
  };
}

function parseRect(value: unknown): Rect | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const x = r.x;
  const y = r.y;
  const width = r.width;
  const height = r.height;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

export function parseNativeUiOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): NativeUiResult {
  const parsed = findLastNativeJsonRecord(stdout);
  if (parsed) {
    const ok = parsed.ok === true;
    const code =
      typeof parsed.code === 'string' && parsed.code.trim()
        ? parsed.code.trim()
        : ok
          ? 'ok'
          : 'helper_error';
    const rawDetail =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error
        : typeof parsed.detail === 'string' && parsed.detail.trim()
          ? parsed.detail
          : '';
    const detail = rawDetail ? compactNativeText(rawDetail) : undefined;
    return {
      ok,
      code,
      windowBounds: parseRect(parsed.windowBounds),
      sessionWxid: typeof parsed.sessionWxid === 'string' ? parsed.sessionWxid : '',
      chatTitle: typeof parsed.chatTitle === 'string' ? parsed.chatTitle : '',
      chatCount: typeof parsed.chatCount === 'string' ? parsed.chatCount : '',
      inputVisible: parsed.inputVisible === true,
      inputFocused: parsed.inputFocused === true,
      draftText: typeof parsed.draftText === 'string' ? parsed.draftText : '',
      hasRefer: parsed.hasRefer === true,
      referText: typeof parsed.referText === 'string' ? parsed.referText : '',
      referCloseRect: parseRect(parsed.referCloseRect),
      inputRect: parseRect(parsed.inputRect),
      sendButtonRect: parseRect(parsed.sendButtonRect),
      sendButtonEnabled: parsed.sendButtonEnabled === true,
      ...(typeof parsed.cleared === 'boolean' ? { cleared: parsed.cleared } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  const err = classifyNativeHelperError(stderr, stdout, exitCode, 'Native UI helper');
  return failResult(err.code, err.detail);
}

function validateRequest(
  request: NativeUiRequest,
  defaultTimeoutMs: number,
):
  | {
      ok: true;
      payload: Record<string, unknown> & { action: NativeUiAction; timeoutMs: number };
    }
  | { ok: false; result: NativeUiResult } {
  const action = request?.action;
  if (typeof action !== 'string' || !VALID_ACTIONS.has(action as NativeUiAction)) {
    return { ok: false, result: failResult('invalid_input', 'Missing or invalid action') };
  }
  const timeoutMs = clampNativeTimeoutMs(
    request.timeoutMs,
    defaultTimeoutMs,
    DEFAULT_NATIVE_UI_TIMEOUT_MS,
  );
  const payload: Record<string, unknown> & { action: NativeUiAction; timeoutMs: number } = {
    action,
    timeoutMs,
  };
  if (action === 'open_chat') {
    const session = typeof request.session === 'string' ? request.session.trim() : '';
    if (!session || !SESSION_RE.test(session)) {
      return { ok: false, result: failResult('invalid_input', 'Missing or invalid session') };
    }
    payload.session = session;
    if (request.focus !== undefined) payload.focus = Boolean(request.focus);
    if (request.checkCurrentDraft !== undefined) {
      payload.checkCurrentDraft = Boolean(request.checkCurrentDraft);
    }
  } else if (action === 'focus_input' || action === 'clear_refer') {
    const expectedSession =
      typeof request.expectedSession === 'string' ? request.expectedSession.trim() : '';
    if (!expectedSession || !SESSION_RE.test(expectedSession)) {
      return {
        ok: false,
        result: failResult('invalid_input', 'Missing or invalid expectedSession'),
      };
    }
    payload.expectedSession = expectedSession;
  } else if (action === 'read_input') {
    if (request.expectedSession !== undefined && request.expectedSession !== '') {
      const expectedSession =
        typeof request.expectedSession === 'string' ? request.expectedSession.trim() : '';
      if (!expectedSession || !SESSION_RE.test(expectedSession)) {
        return {
          ok: false,
          result: failResult('invalid_input', 'Invalid expectedSession'),
        };
      }
      payload.expectedSession = expectedSession;
    }
  }
  return { ok: true, payload };
}

export function createNativeUiRunner(config: NativeUiConfig = {}): NativeUiFn {
  const enabled =
    config.enabled !== undefined
      ? Boolean(config.enabled)
      : process.env.WXARC_NATIVE_UI !== '0';
  const pythonPath = (
    config.pythonPath ||
    process.env.WXARC_NATIVE_UI_PYTHON ||
    ''
  ).trim();
  const helperPath = (
    config.helperPath ||
    process.env.WXARC_NATIVE_UI_HELPER ||
    defaultNativeUiHelperPath()
  ).trim();
  const useSudo = config.useSudo !== false;
  const defaultTimeoutMs = config.timeoutMs ?? DEFAULT_NATIVE_UI_TIMEOUT_MS;

  return async (request: NativeUiRequest, signal?: AbortSignal): Promise<NativeUiResult> => {
    if (!enabled) {
      return failResult('not_configured', 'Native UI disabled');
    }
    if (!pythonPath || !helperPath || !existsSync(helperPath)) {
      return failResult('not_configured', 'Native UI helper or python path missing');
    }
    const validated = validateRequest(request, defaultTimeoutMs);
    if (!validated.ok) return validated.result;
    if (signal?.aborted) {
      return failResult('timeout', 'Native UI aborted before start');
    }
    return spawnNativeHelper({
      pythonPath,
      helperPath,
      useSudo,
      payload: validated.payload,
      outerTimeoutMs: validated.payload.timeoutMs + NATIVE_UI_OUTER_GRACE_MS,
      abortDetail: 'Native UI wait aborted; allowing helper graceful detach',
      timeoutDetail: 'Native UI helper exceeded graceful wait window',
      signal,
      fail: failResult,
      parseOutput: parseNativeUiOutput,
    });
  };
}

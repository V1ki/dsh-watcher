import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
const MAX_OUTPUT_BYTES = 65536;
const FRIDA_UNAVAILABLE_RE =
  /sudo:|a password is required|not allowed to execute|No module named ['"]?frida['"]?/i;
const MISSING_FILE_RE = /No such file or directory/i;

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

function compactText(raw: string, maxLen = 200): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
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
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (typeof parsed.ok !== 'boolean' && typeof parsed.code !== 'string') continue;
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
      const detail = rawDetail ? compactText(rawDetail) : undefined;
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
    } catch {
      continue;
    }
  }
  const combinedErr = compactText(stderr || stdout);
  if (FRIDA_UNAVAILABLE_RE.test(stderr)) {
    return failResult('frida_unavailable', combinedErr || 'Frida helper unavailable');
  }
  if (MISSING_FILE_RE.test(stderr)) {
    return failResult('not_configured', combinedErr || 'Native UI helper not found');
  }
  return failResult(
    'helper_error',
    combinedErr || `Native UI helper exited with code ${exitCode ?? 'unknown'}`,
  );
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
  const rawTimeout = request.timeoutMs ?? defaultTimeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(1000, Math.min(15000, Math.floor(rawTimeout)))
      : DEFAULT_NATIVE_UI_TIMEOUT_MS;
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
    const command = useSudo ? '/usr/bin/sudo' : pythonPath;
    const args = useSudo ? ['-n', pythonPath, helperPath] : [helperPath];
    const outerTimeoutMs = validated.payload.timeoutMs + NATIVE_UI_OUTER_GRACE_MS;

    return new Promise<NativeUiResult>((resolvePromise) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      const child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${dirname(pythonPath)}:/usr/local/bin:/opt/homebrew/bin:${process.env.PATH || '/usr/bin:/bin'}`,
        },
      });
      const finish = (result: NativeUiResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(result);
      };
      const onTimeout = (detail: string): void => {
        if (settled) return;
        child.unref();
        finish(failResult('timeout', detail));
      };
      const onAbort = (): void => {
        onTimeout('Native UI wait aborted; allowing helper graceful detach');
      };
      const watchdog = setTimeout(() => {
        onTimeout('Native UI helper exceeded graceful wait window');
      }, outerTimeoutMs);
      watchdog.unref();
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
        }
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        const code = error.code === 'ENOENT' ? 'not_configured' : 'frida_unavailable';
        finish(failResult(code, compactText(error.message)));
      });
      child.on('close', (exitCode) => {
        finish(parseNativeUiOutput(stdout, stderr, exitCode));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(validated.payload));
    });
  };
}

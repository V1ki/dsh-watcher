import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';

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
const MAX_OUTPUT_BYTES = 65536;
const FALLBACK_CODES = new Set(['not_configured', 'unsupported_build', 'frida_unavailable']);
const FRIDA_UNAVAILABLE_RE =
  /sudo:|a password is required|not allowed to execute|No module named ['"]?frida['"]?/i;
const MISSING_FILE_RE = /No such file or directory/i;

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

function compactText(raw: string, maxLen = 200): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

export function parseNativeComposeOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): NativeComposeResult {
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
      const quoteApplied = parsed.quoteApplied === true;
      const rawMentions = parsed.mentionsApplied;
      const mentionsApplied =
        typeof rawMentions === 'number' && Number.isInteger(rawMentions) && rawMentions >= 0
          ? rawMentions
          : 0;
      const detail =
        typeof parsed.detail === 'string' && parsed.detail.trim()
          ? compactText(parsed.detail)
          : undefined;
      return {
        ok,
        code,
        quoteApplied,
        mentionsApplied,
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
    return failResult('not_configured', combinedErr || 'Native compose helper not found');
  }
  return failResult(
    'helper_error',
    combinedErr || `Native compose helper exited with code ${exitCode ?? 'unknown'}`,
  );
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
  const rawTimeout = request.timeoutMs ?? defaultTimeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(1000, Math.min(15000, Math.floor(rawTimeout)))
      : DEFAULT_NATIVE_COMPOSE_TIMEOUT_MS;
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
    const command = useSudo ? '/usr/bin/sudo' : pythonPath;
    const args = useSudo ? ['-n', pythonPath, helperPath] : [helperPath];
    const outerTimeoutMs = validated.payload.timeoutMs + NATIVE_COMPOSE_OUTER_GRACE_MS;

    return new Promise<NativeComposeResult>((resolvePromise) => {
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
      const finish = (result: NativeComposeResult): void => {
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
        onTimeout('Native compose wait aborted; allowing helper graceful detach');
      };
      const watchdog = setTimeout(() => {
        onTimeout('Native compose helper exceeded graceful wait window');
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
        finish(parseNativeComposeOutput(stdout, stderr, exitCode));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(validated.payload));
    });
  };
}

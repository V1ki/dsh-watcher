import { spawn } from 'node:child_process';
import { dirname } from 'node:path';

export const NATIVE_HELPER_MAX_OUTPUT_BYTES = 65536;
export const NATIVE_HELPER_FRIDA_UNAVAILABLE_RE =
  /sudo:|a password is required|not allowed to execute|No module named ['"]?frida['"]?/i;
export const NATIVE_HELPER_MISSING_FILE_RE = /No such file or directory/i;

export function compactNativeText(raw: string, maxLen = 200): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

export function clampNativeTimeoutMs(
  rawTimeout: unknown,
  defaultTimeoutMs: number,
  fallbackMs: number,
): number {
  const candidate = rawTimeout ?? defaultTimeoutMs;
  return typeof candidate === 'number' && Number.isFinite(candidate)
    ? Math.max(1000, Math.min(15000, Math.floor(candidate)))
    : fallbackMs;
}

export function findLastNativeJsonRecord(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (typeof parsed.ok !== 'boolean' && typeof parsed.code !== 'string') continue;
      return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

export function parseNativeEnvelope(
  stdout: string,
): { parsed: Record<string, unknown>; ok: boolean; code: string } | null {
  const parsed = findLastNativeJsonRecord(stdout);
  if (!parsed) return null;
  const ok = parsed.ok === true;
  const code =
    typeof parsed.code === 'string' && parsed.code.trim()
      ? parsed.code.trim()
      : ok
        ? 'ok'
        : 'helper_error';
  return { parsed, ok, code };
}

export function classifyNativeHelperError(
  stderr: string,
  stdout: string,
  exitCode: number | null,
  helperLabel: string,
): { code: 'frida_unavailable' | 'not_configured' | 'helper_error'; detail: string } {
  const combinedErr = compactNativeText(stderr || stdout);
  if (NATIVE_HELPER_FRIDA_UNAVAILABLE_RE.test(stderr)) {
    return { code: 'frida_unavailable', detail: combinedErr || 'Frida helper unavailable' };
  }
  if (NATIVE_HELPER_MISSING_FILE_RE.test(stderr)) {
    return { code: 'not_configured', detail: combinedErr || `${helperLabel} not found` };
  }
  return {
    code: 'helper_error',
    detail: combinedErr || `${helperLabel} exited with code ${exitCode ?? 'unknown'}`,
  };
}

export interface SpawnNativeHelperOptions<T> {
  pythonPath: string;
  helperPath: string;
  useSudo: boolean;
  payload: unknown;
  outerTimeoutMs: number;
  abortDetail: string;
  timeoutDetail: string;
  signal?: AbortSignal;
  fail: (code: string, detail?: string) => T;
  parseOutput: (stdout: string, stderr: string, exitCode: number | null) => T;
}

export function spawnNativeHelper<T>(options: SpawnNativeHelperOptions<T>): Promise<T> {
  const {
    pythonPath,
    helperPath,
    useSudo,
    payload,
    outerTimeoutMs,
    abortDetail,
    timeoutDetail,
    signal,
    fail,
    parseOutput,
  } = options;
  const command = useSudo ? '/usr/bin/sudo' : pythonPath;
  const args = useSudo ? ['-n', pythonPath, helperPath] : [helperPath];

  return new Promise<T>((resolvePromise) => {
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
    const finish = (result: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal?.removeEventListener('abort', onAbort);
      resolvePromise(result);
    };
    const onTimeout = (detail: string): void => {
      if (settled) return;
      child.unref();
      finish(fail('timeout', detail));
    };
    const onAbort = (): void => {
      onTimeout(abortDetail);
    };
    const watchdog = setTimeout(() => {
      onTimeout(timeoutDetail);
    }, outerTimeoutMs);
    watchdog.unref();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < NATIVE_HELPER_MAX_OUTPUT_BYTES) {
        stdout += chunk.slice(0, NATIVE_HELPER_MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < NATIVE_HELPER_MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, NATIVE_HELPER_MAX_OUTPUT_BYTES - stderr.length);
      }
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code === 'ENOENT' ? 'not_configured' : 'frida_unavailable';
      finish(fail(code, compactNativeText(error.message)));
    });
    child.on('close', (exitCode) => {
      finish(parseOutput(stdout, stderr, exitCode));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(payload));
  });
}

import type {
  AttentionDecision,
  AttentionPolicy,
  NotifyChannel,
  PresenceMode,
  RouterActionLevel,
  ScheduleSlot,
} from './contracts.js';

export const WEB_ACTIVE_TTL_MS = 2 * 60 * 1000;

export const DEFAULT_ATTENTION_POLICY: AttentionPolicy = {
  enabled: true,
  timezone: 'Asia/Shanghai',
  workStartHour: 9,
  workEndHour: 19,
  presenceMode: 'auto',
  lastWebActiveAt: null,
  workHoursDest: 'web',
  offHoursDest: 'wechat',
  quietHoursEnabled: true,
  quietStart: '23:00',
  quietEnd: '06:30',
  quietDest: 'defer',
  awayFallbackDest: 'wechat',
  wechatTarget: 'filehelper',
  triageFilterEnabled: true,
  defaultMaxLevel: 'prepare',
};

const VALID_PRESENCE_MODES = new Set<PresenceMode>(['auto', 'present', 'away']);
const VALID_NOTIFY_CHANNELS = new Set<NotifyChannel>(['web', 'wechat', 'defer', 'none']);
const VALID_ACTION_LEVELS = new Set<RouterActionLevel>(['ignore', 'inform', 'prepare', 'act']);

export interface ResolveAttentionInput {
  now?: Date;
  urgent?: boolean;
  webActive?: boolean;
}

interface LocalDateParts {
  hour: number;
  minute: number;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function parseClockMinutes(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return hour * 60 + minute;
}

function formatClockMinutes(totalMinutes: number): string {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function normalizeClockTime(raw: unknown, fallback: string): string {
  const parsed = parseClockMinutes(raw);
  if (parsed === null) return fallback;
  return formatClockMinutes(parsed);
}

function normalizeChannel(raw: unknown, fallback: NotifyChannel): NotifyChannel {
  if (typeof raw === 'string' && VALID_NOTIFY_CHANNELS.has(raw as NotifyChannel)) {
    return raw as NotifyChannel;
  }
  return fallback;
}

export function normalizeAttentionPolicy(raw?: Partial<AttentionPolicy> | null): AttentionPolicy {
  const input = raw ?? {};
  const timezone =
    typeof input.timezone === 'string' && input.timezone.trim() && isValidTimeZone(input.timezone.trim())
      ? input.timezone.trim()
      : DEFAULT_ATTENTION_POLICY.timezone;
  const presenceMode: PresenceMode =
    typeof input.presenceMode === 'string' && VALID_PRESENCE_MODES.has(input.presenceMode as PresenceMode)
      ? (input.presenceMode as PresenceMode)
      : DEFAULT_ATTENTION_POLICY.presenceMode;
  const defaultMaxLevel: RouterActionLevel =
    typeof input.defaultMaxLevel === 'string' && VALID_ACTION_LEVELS.has(input.defaultMaxLevel as RouterActionLevel)
      ? (input.defaultMaxLevel as RouterActionLevel)
      : DEFAULT_ATTENTION_POLICY.defaultMaxLevel;
  const lastWebActiveAt =
    typeof input.lastWebActiveAt === 'string' && !Number.isNaN(Date.parse(input.lastWebActiveAt))
      ? input.lastWebActiveAt
      : null;
  const wechatTarget =
    typeof input.wechatTarget === 'string' && input.wechatTarget.trim()
      ? input.wechatTarget.trim()
      : DEFAULT_ATTENTION_POLICY.wechatTarget;

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_ATTENTION_POLICY.enabled,
    timezone,
    workStartHour: clampInt(input.workStartHour, 0, 23, DEFAULT_ATTENTION_POLICY.workStartHour),
    workEndHour: clampInt(input.workEndHour, 1, 24, DEFAULT_ATTENTION_POLICY.workEndHour),
    presenceMode,
    lastWebActiveAt,
    workHoursDest: normalizeChannel(input.workHoursDest, DEFAULT_ATTENTION_POLICY.workHoursDest),
    offHoursDest: normalizeChannel(input.offHoursDest, DEFAULT_ATTENTION_POLICY.offHoursDest),
    quietHoursEnabled:
      typeof input.quietHoursEnabled === 'boolean'
        ? input.quietHoursEnabled
        : DEFAULT_ATTENTION_POLICY.quietHoursEnabled,
    quietStart: normalizeClockTime(input.quietStart, DEFAULT_ATTENTION_POLICY.quietStart),
    quietEnd: normalizeClockTime(input.quietEnd, DEFAULT_ATTENTION_POLICY.quietEnd),
    quietDest: normalizeChannel(input.quietDest, DEFAULT_ATTENTION_POLICY.quietDest),
    awayFallbackDest: normalizeChannel(input.awayFallbackDest, DEFAULT_ATTENTION_POLICY.awayFallbackDest),
    wechatTarget,
    triageFilterEnabled:
      typeof input.triageFilterEnabled === 'boolean'
        ? input.triageFilterEnabled
        : DEFAULT_ATTENTION_POLICY.triageFilterEnabled,
    defaultMaxLevel,
  };
}

export function isWebActive(lastWebActiveAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!lastWebActiveAt) return false;
  const parsed = Date.parse(lastWebActiveAt);
  if (Number.isNaN(parsed)) return false;
  const delta = now.getTime() - parsed;
  return delta <= WEB_ACTIVE_TTL_MS && delta >= -60_000;
}

function readLocalParts(formatter: Intl.DateTimeFormat, date: Date): LocalDateParts {
  const parts = formatter.formatToParts(date);
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    if (part.type === 'minute') minute = Number(part.value) % 60;
  }
  return { hour, minute };
}

export function getLocalDateParts(date: Date, timezone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return readLocalParts(formatter, date);
}

export function resolveScheduleSlot(policy: AttentionPolicy, now: Date = new Date()): ScheduleSlot {
  const parts = getLocalDateParts(now, policy.timezone);
  if (policy.quietHoursEnabled) {
    const startMins =
      parseClockMinutes(policy.quietStart) ??
      parseClockMinutes(DEFAULT_ATTENTION_POLICY.quietStart) ??
      23 * 60;
    const endMins =
      parseClockMinutes(policy.quietEnd) ??
      parseClockMinutes(DEFAULT_ATTENTION_POLICY.quietEnd) ??
      6 * 60 + 30;
    if (startMins !== endMins) {
      const nowMins = parts.hour * 60 + parts.minute;
      const inQuiet =
        startMins > endMins
          ? nowMins >= startMins || nowMins < endMins
          : nowMins >= startMins && nowMins < endMins;
      if (inQuiet) {
        return 'quiet';
      }
    }
  }
  if (policy.workStartHour < policy.workEndHour) {
    return parts.hour >= policy.workStartHour && parts.hour < policy.workEndHour ? 'work' : 'off_hours';
  }
  if (policy.workStartHour > policy.workEndHour) {
    return parts.hour >= policy.workStartHour || parts.hour < policy.workEndHour ? 'work' : 'off_hours';
  }
  return 'work';
}

function computeNextLocalClockIso(
  now: Date,
  timezone: string,
  targetHour: number,
  targetMinute: number,
): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const nowMs = now.getTime();
  const firstMinMs = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
  const targetMins = targetHour * 60 + targetMinute;
  const firstParts = readLocalParts(formatter, new Date(firstMinMs));
  const firstMins = firstParts.hour * 60 + firstParts.minute;
  const deltaMins = (targetMins - firstMins + 1440) % 1440;
  let guessMs = firstMinMs + deltaMins * 60_000;

  for (let i = 0; i < 3; i += 1) {
    const actual = readLocalParts(formatter, new Date(guessMs));
    if (guessMs > nowMs && actual.hour === targetHour && actual.minute === targetMinute) {
      return new Date(guessMs).toISOString();
    }
    let diff = targetMins - (actual.hour * 60 + actual.minute);
    if (diff > 720) diff -= 1440;
    if (diff < -720) diff += 1440;
    if (diff === 0) break;
    guessMs += diff * 60_000;
  }

  const scanStartMs = Math.max(firstMinMs, guessMs - 120 * 60_000);
  for (let step = 0; step <= 240; step += 1) {
    const candidateMs = scanStartMs + step * 60_000;
    if (candidateMs <= nowMs) continue;
    const parts = readLocalParts(formatter, new Date(candidateMs));
    if (parts.hour === targetHour && parts.minute === targetMinute) {
      return new Date(candidateMs).toISOString();
    }
  }

  return new Date(firstMinMs + deltaMins * 60_000).toISOString();
}

export function computeNextWorkStartIso(now: Date, policy: AttentionPolicy): string {
  return computeNextLocalClockIso(now, policy.timezone, policy.workStartHour, 0);
}

export function computeNextQuietEndIso(now: Date, policy: AttentionPolicy): string {
  const endMins =
    parseClockMinutes(policy.quietEnd) ??
    parseClockMinutes(DEFAULT_ATTENTION_POLICY.quietEnd) ??
    6 * 60 + 30;
  return computeNextLocalClockIso(now, policy.timezone, Math.floor(endMins / 60), endMins % 60);
}

export function resolveAttentionDestination(
  policy: AttentionPolicy,
  input: ResolveAttentionInput = {},
): AttentionDecision {
  const now = input.now ?? new Date();
  const urgent = Boolean(input.urgent);
  const slot = resolveScheduleSlot(policy, now);
  const webActive = typeof input.webActive === 'boolean' ? input.webActive : isWebActive(policy.lastWebActiveAt, now);
  const present = policy.presenceMode === 'present' || (policy.presenceMode === 'auto' && webActive);

  let destination: NotifyChannel =
    slot === 'work' ? policy.workHoursDest : slot === 'off_hours' ? policy.offHoursDest : policy.quietDest;
  let reason = `${slot}_${present ? 'present' : 'away'}_policy_${destination}`;

  if (destination === 'web' && !present) {
    destination = policy.awayFallbackDest;
    reason = `${slot}_away_fallback_${destination}`;
  }

  if (urgent && (destination === 'defer' || destination === 'none')) {
    destination = present ? 'web' : policy.awayFallbackDest;
    reason = `urgent_override_${slot}_${destination}`;
  }

  const dueAt =
    destination === 'defer'
      ? slot === 'quiet'
        ? computeNextQuietEndIso(now, policy)
        : computeNextWorkStartIso(now, policy)
      : null;

  return {
    destination,
    slot,
    present,
    reason,
    dueAt,
  };
}

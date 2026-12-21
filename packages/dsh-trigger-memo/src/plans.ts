import type {
  MemoIntent,
  MemoPlanRecord,
  MemoPlanRule,
  MemoPlanScheduleKind,
  MemoTemporaryOverride,
  MemoTimeMode,
} from '@local/dsh-hub/contracts';

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_GRACE_MINUTES = 15;
export const DEFAULT_INTERVAL_ACTIVE_START = '09:00';
export const DEFAULT_INTERVAL_ACTIVE_END = '21:30';
export const DEFAULT_MAX_UNANSWERED = 2;
export const DEFAULT_BACKOFF_MAX_MINUTES = 180;
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 720;

export interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

export interface LocalDateTimeParts extends LocalDateParts {
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

export interface NormalizedPlanRule extends MemoPlanRule {
  targetLocal?: string;
  windowStartLocal?: string;
  windowEndLocal?: string;
  weekdays?: number[];
  everyMinutes?: number;
  activeStartLocal?: string;
  activeEndLocal?: string;
  skipIfDone?: boolean;
  graceMinutes: number;
  maxUnanswered?: number;
  backoffMaxMinutes?: number;
  untilAt?: string | null;
  maxOccurrences?: number | null;
}

export interface ComputedOccurrence {
  occurrenceSeq: number;
  timeMode: MemoTimeMode;
  targetAt: string;
  windowStart: string;
  windowEnd: string;
  randomFireAt: string;
  expiresAt: string;
  nextCheckAt: string;
  localDate: string;
  effectiveEveryMinutes?: number;
}

export interface ComputeOccurrenceOptions {
  rng?: () => number;
  tickIntervalMs?: number;
  minLocalDate?: string;
  skipLocalDates?: ReadonlySet<string>;
  isInitial?: boolean;
  anchorDate?: Date;
  completedOccurrences?: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const EXPLICIT_TZ_PATTERN =
  /[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/;
const ISO_DATETIME_PREFIX_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?/;
const NAIVE_DATETIME_PATTERN =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
const LOCAL_HM_PATTERN = /^(\d{1,2}):(\d{2})$/;
const LOCAL_DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timeZone, cached);
  }
  return cached;
}

export function assertValidTimeZone(timeZone: string): string {
  const trimmed = String(timeZone || '').trim() || DEFAULT_TIMEZONE;
  try {
    getDateTimeFormatter(trimmed);
    return trimmed;
  } catch {
    throw new TypeError(`Invalid IANA timezone: ${trimmed}`);
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function isValidTimeParts(hour: number, minute: number, second: number): boolean {
  return (
    Number.isInteger(hour) &&
    Number.isInteger(minute) &&
    Number.isInteger(second) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

export function getLocalDateTimeParts(date: Date, timeZone = DEFAULT_TIMEZONE): LocalDateTimeParts {
  const tz = assertValidTimeZone(timeZone);
  const parts = getDateTimeFormatter(tz).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 1;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 1;
  }

  return { year, month, day, hour, minute, second, weekday };
}

export function formatLocalDateKey(date: Date, timeZone = DEFAULT_TIMEZONE): string {
  const parts = getLocalDateTimeParts(date, timeZone);
  return formatDatePartsKey(parts);
}

export function formatDatePartsKey(parts: LocalDateParts): string {
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addLocalDays(parts: LocalDateParts, deltaDays: number): LocalDateParts {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function localDateIsoWeekday(parts: LocalDateParts): number {
  const wd = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

export function localDateTimeToUtcMs(
  parts: LocalDateParts & {
    hour: number;
    minute: number;
    second?: number;
    millisecond?: number;
  },
  timeZone = DEFAULT_TIMEZONE,
): number {
  const tz = assertValidTimeZone(timeZone);
  const second = parts.second ?? 0;
  const millisecond = parts.millisecond ?? 0;
  const targetAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    second,
    millisecond,
  );
  const targetSecAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    second,
    0,
  );

  const observedSecUtc = (utcMs: number): number => {
    const obs = getLocalDateTimeParts(new Date(utcMs), tz);
    return Date.UTC(obs.year, obs.month - 1, obs.day, obs.hour, obs.minute, obs.second, 0);
  };

  let candidate = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const diff = targetSecAsUtc - observedSecUtc(candidate);
    if (diff === 0) break;
    candidate += diff;
  }

  const finalObs = observedSecUtc(candidate);
  if (finalObs === targetSecAsUtc) {
    return candidate;
  }

  let loSec = Math.floor(candidate / 1000);
  let hiSec = loSec;
  if (finalObs < targetSecAsUtc) {
    for (let h = 1; h <= 4; h += 1) {
      hiSec = loSec + h * 3600;
      if (observedSecUtc(hiSec * 1000) >= targetSecAsUtc) break;
    }
  } else {
    for (let h = 1; h <= 4; h += 1) {
      loSec = hiSec - h * 3600;
      if (observedSecUtc(loSec * 1000) < targetSecAsUtc) break;
    }
  }

  if (observedSecUtc(loSec * 1000) < targetSecAsUtc && observedSecUtc(hiSec * 1000) >= targetSecAsUtc) {
    while (loSec + 1 < hiSec) {
      const mid = Math.floor((loSec + hiSec) / 2);
      if (observedSecUtc(mid * 1000) >= targetSecAsUtc) {
        hiSec = mid;
      } else {
        loSec = mid;
      }
    }
    return hiSec * 1000;
  }

  return candidate;
}

function localDayHmToUtcMs(
  day: LocalDateParts,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  return localDateTimeToUtcMs({ ...day, hour, minute, second: 0 }, timeZone);
}

export function nextLocalMidnightUtcIso(now: Date, timeZone = DEFAULT_TIMEZONE): string {
  const tomorrow = addLocalDays(getLocalDateTimeParts(now, timeZone), 1);
  return new Date(localDayHmToUtcMs(tomorrow, 0, 0, timeZone)).toISOString();
}

export function parseLocalDateKey(localDate: string): LocalDateParts | null {
  const match = LOCAL_DATE_KEY_PATTERN.exec(localDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return { year, month, day };
}

export function isLocalDateKey(value: unknown): value is string {
  return typeof value === 'string' && parseLocalDateKey(value) !== null;
}

export function resolveOccurrenceLocalDate(
  memo: {
    timeMode?: MemoTimeMode | null;
    windowStart?: string | null;
    targetAt?: string | null;
    randomFireAt?: string | null;
    createdAt?: string | null;
    metadata?: Record<string, unknown> | null;
  },
  timeZone = DEFAULT_TIMEZONE,
  fallbackNowIso?: string,
): string {
  const fromMeta = memo.metadata?.occurrenceLocalDate;
  if (isLocalDateKey(fromMeta)) {
    return fromMeta.trim();
  }
  const primaryIso =
    memo.timeMode === 'exact'
      ? (memo.targetAt ?? memo.windowStart ?? memo.randomFireAt ?? memo.createdAt ?? fallbackNowIso)
      : (memo.windowStart ?? memo.targetAt ?? memo.randomFireAt ?? memo.createdAt ?? fallbackNowIso);
  for (const iso of [primaryIso, fallbackNowIso]) {
    if (typeof iso === 'string' && iso.trim()) {
      const parsedMs = Date.parse(iso);
      if (Number.isFinite(parsedMs)) {
        return formatLocalDateKey(new Date(parsedMs), timeZone);
      }
    }
  }
  return formatLocalDateKey(new Date(), timeZone);
}

export function computeMinLocalDateAfter(
  localDate: string,
  now: Date,
  timeZone = DEFAULT_TIMEZONE,
): string {
  const todayLocal = formatLocalDateKey(now, timeZone);
  const nextDay = nextLocalDateKey(localDate);
  return nextDay >= todayLocal ? nextDay : todayLocal;
}

export function localMidnightUtcIsoForNextDay(
  localDate: string,
  timeZone = DEFAULT_TIMEZONE,
): string {
  const parsed = parseLocalDateKey(localDate);
  if (!parsed) {
    return nextLocalMidnightUtcIso(new Date(), timeZone);
  }
  return new Date(localDayHmToUtcMs(addLocalDays(parsed, 1), 0, 0, timeZone)).toISOString();
}

export function parseLocalHm(raw: string): { hour: number; minute: number; formatted: string } {
  const trimmed = String(raw || '').trim();
  const match = LOCAL_HM_PATTERN.exec(trimmed);
  if (!match) {
    throw new TypeError(`Invalid local HH:MM time: ${raw}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!isValidTimeParts(hour, minute, 0)) {
    throw new RangeError(`Out-of-range local HH:MM time: ${raw}`);
  }
  return {
    hour,
    minute,
    formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function parseValidatedDateTimeParts(
  match: RegExpExecArray,
  raw: string,
  errorPrefix: string,
): LocalDateParts & { hour: number; minute: number; second: number } {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  if (!isValidCalendarDate(year, month, day) || !isValidTimeParts(hour, minute, second)) {
    throw new RangeError(`${errorPrefix}: ${raw}`);
  }
  return { year, month, day, hour, minute, second };
}

export function parseTimestampToUtcIso(
  raw: string | Date,
  defaultTz = DEFAULT_TIMEZONE,
): string {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) {
      throw new RangeError('Invalid Date timestamp');
    }
    return raw.toISOString();
  }
  if (typeof raw !== 'string') {
    throw new TypeError('Timestamp must be a non-empty string or Date');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TypeError('Timestamp must be a non-empty string');
  }

  if (EXPLICIT_TZ_PATTERN.test(trimmed)) {
    const isoPrefix = ISO_DATETIME_PREFIX_PATTERN.exec(trimmed);
    if (isoPrefix) {
      parseValidatedDateTimeParts(isoPrefix, raw, 'Invalid calendar timestamp');
    }
    const normalized = trimmed
      .replace(' ', 'T')
      .replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
      .replace(/([+-]\d{2})$/, '$1:00');
    const ms = Date.parse(normalized);
    if (!Number.isFinite(ms)) {
      throw new TypeError(`Invalid timestamp: ${raw}`);
    }
    return new Date(ms).toISOString();
  }

  const naiveMatch = NAIVE_DATETIME_PATTERN.exec(trimmed);
  if (naiveMatch) {
    const parts = parseValidatedDateTimeParts(naiveMatch, raw, 'Invalid local calendar timestamp');
    const millisecond = Number(naiveMatch[7] !== undefined ? naiveMatch[7].padEnd(3, '0') : '0');
    const utcMs = localDateTimeToUtcMs({ ...parts, millisecond }, defaultTz);
    return new Date(utcMs).toISOString();
  }

  throw new TypeError(`Invalid timestamp: ${raw}`);
}

export function normalizeOptionalUtcIso(
  raw: string | Date | null | undefined,
  fieldName: string,
  defaultTz = DEFAULT_TIMEZONE,
): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  try {
    return parseTimestampToUtcIso(raw, defaultTz);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TypeError(`Invalid ${fieldName}: ${msg}`);
  }
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function pickRandomFireAt(
  windowStart: string | Date,
  windowEnd: string | Date,
  rng: () => number = Math.random,
  tickIntervalMs = 60_000,
): string {
  const startIso = parseTimestampToUtcIso(windowStart);
  const endIso = parseTimestampToUtcIso(windowEnd);
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new TypeError('Invalid windowStart or windowEnd timestamp');
  }
  if (endMs <= startMs) {
    throw new RangeError('windowEnd must be strictly after windowStart');
  }

  const safetyMarginMs = Math.max(120_000, 2 * Math.max(5_000, tickIntervalMs));
  const latestCandidateMs = Math.max(startMs, endMs - safetyMarginMs);
  if (latestCandidateMs <= startMs) {
    return new Date(startMs).toISOString();
  }

  const startMinute = Math.ceil(startMs / 60_000);
  const endMinute = Math.floor(latestCandidateMs / 60_000);
  const firstOdd = ((startMinute % 2) + 2) % 2 === 1 ? startMinute : startMinute + 1;
  const lastOdd = ((endMinute % 2) + 2) % 2 === 1 ? endMinute : endMinute - 1;
  const oddCount = firstOdd <= lastOdd ? Math.floor((lastOdd - firstOdd) / 2) + 1 : 0;

  const r = clampNumber(rng(), 0, 0.9999999);

  if (oddCount > 0) {
    const chosenMinute = firstOdd + Math.floor(r * oddCount) * 2;
    const secOffset = Math.floor(clampNumber(rng(), 0, 0.9999999) * 50) + 5;
    const candidateMs = Math.min(
      latestCandidateMs,
      Math.max(startMs, chosenMinute * 60_000 + secOffset * 1000),
    );
    const checkDate = new Date(candidateMs);
    if (checkDate.getUTCMinutes() % 2 === 1) {
      return checkDate.toISOString();
    }
    const minuteBaseMs = chosenMinute * 60_000;
    if (minuteBaseMs >= startMs && minuteBaseMs <= latestCandidateMs) {
      return new Date(minuteBaseMs).toISOString();
    }
  }

  const midMs = Math.floor(startMs + r * (latestCandidateMs - startMs));
  const fallback = new Date(midMs);
  if (fallback.getUTCMinutes() === 0 && midMs + 60_000 <= latestCandidateMs) {
    return new Date(midMs + 60_000).toISOString();
  }
  return fallback.toISOString();
}

export function normalizePlanRule(
  scheduleKind: MemoPlanScheduleKind,
  timeMode: MemoTimeMode,
  rawRule: MemoPlanRule,
  timezone = DEFAULT_TIMEZONE,
): NormalizedPlanRule {
  const tz = assertValidTimeZone(timezone);
  const graceRaw = Number(rawRule.graceMinutes);
  const graceMinutes =
    Number.isFinite(graceRaw) && graceRaw >= 0
      ? Math.min(180, Math.trunc(graceRaw))
      : DEFAULT_GRACE_MINUTES;
  const untilAt = normalizeOptionalUtcIso(
    typeof rawRule.untilAt === 'string' ? rawRule.untilAt : null,
    'rule.untilAt',
    tz,
  );
  let maxOccurrences: number | null = null;
  if (rawRule.maxOccurrences !== undefined && rawRule.maxOccurrences !== null) {
    const maxOccRaw = Number(rawRule.maxOccurrences);
    if (!Number.isInteger(maxOccRaw) || maxOccRaw < 1) {
      throw new RangeError('Plan rule maxOccurrences must be a positive integer');
    }
    maxOccurrences = maxOccRaw;
  }

  const sharedBounds = {
    graceMinutes,
    ...(untilAt ? { untilAt } : {}),
    ...(maxOccurrences !== null ? { maxOccurrences } : {}),
  };

  if (scheduleKind === 'interval') {
    const everyRaw = Number(rawRule.everyMinutes ?? rawRule.intervalMinutes);
    if (!Number.isFinite(everyRaw) || everyRaw <= 0) {
      throw new TypeError('Interval plan requires a positive everyMinutes');
    }
    const everyMinutes = Math.round(
      clampNumber(everyRaw, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES),
    );
    const activeStart = parseLocalHm(
      String(rawRule.activeStartLocal ?? rawRule.activeStartTime ?? DEFAULT_INTERVAL_ACTIVE_START),
    ).formatted;
    const activeEnd = parseLocalHm(
      String(rawRule.activeEndLocal ?? rawRule.activeEndTime ?? DEFAULT_INTERVAL_ACTIVE_END),
    ).formatted;
    const maxUnansweredRaw = Number(rawRule.maxUnanswered ?? rawRule.maxUnansweredStreak);
    const maxUnanswered =
      Number.isFinite(maxUnansweredRaw) && maxUnansweredRaw >= 1
        ? Math.min(10, Math.trunc(maxUnansweredRaw))
        : DEFAULT_MAX_UNANSWERED;
    const backoffRaw = Number(rawRule.backoffMaxMinutes ?? rawRule.maxIntervalMinutes);
    const backoffMaxMinutes = Math.round(
      clampNumber(
        Number.isFinite(backoffRaw) && backoffRaw > 0 ? backoffRaw : DEFAULT_BACKOFF_MAX_MINUTES,
        everyMinutes,
        MAX_INTERVAL_MINUTES,
      ),
    );

    return {
      everyMinutes,
      intervalMinutes: everyMinutes,
      activeStartLocal: activeStart,
      activeStartTime: activeStart,
      activeEndLocal: activeEnd,
      activeEndTime: activeEnd,
      maxUnanswered,
      maxUnansweredStreak: maxUnanswered,
      backoffMaxMinutes,
      maxIntervalMinutes: backoffMaxMinutes,
      ...sharedBounds,
    };
  }

  let weekdays: number[] | undefined;
  if (scheduleKind === 'weekly') {
    if (!Array.isArray(rawRule.weekdays) || rawRule.weekdays.length === 0) {
      throw new TypeError('Weekly plan requires a non-empty weekdays array (1=Mon..7=Sun)');
    }
    const cleaned = Array.from(
      new Set(
        rawRule.weekdays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7),
      ),
    ).sort((a, b) => a - b);
    if (cleaned.length === 0) {
      throw new RangeError('Weekly plan weekdays must contain integers 1..7');
    }
    weekdays = cleaned;
  }

  const calendarBase = {
    ...(weekdays ? { weekdays } : {}),
    skipIfDone: rawRule.skipIfDone !== false,
    ...sharedBounds,
  };

  if (timeMode === 'exact') {
    const rawTarget = rawRule.targetLocal ?? rawRule.time;
    if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
      throw new TypeError(`${scheduleKind} exact plan requires targetLocal (HH:MM)`);
    }
    const targetLocal = parseLocalHm(rawTarget).formatted;
    return {
      targetLocal,
      time: targetLocal,
      ...calendarBase,
    };
  }

  const rawStart = rawRule.windowStartLocal ?? rawRule.windowStartTime;
  const rawEnd = rawRule.windowEndLocal ?? rawRule.windowEndTime;
  if (typeof rawStart !== 'string' || !rawStart.trim() || typeof rawEnd !== 'string' || !rawEnd.trim()) {
    throw new TypeError(`${scheduleKind} window plan requires windowStartLocal and windowEndLocal (HH:MM)`);
  }
  const windowStartLocal = parseLocalHm(rawStart).formatted;
  const windowEndLocal = parseLocalHm(rawEnd).formatted;
  return {
    windowStartLocal,
    windowStartTime: windowStartLocal,
    windowEndLocal,
    windowEndTime: windowEndLocal,
    ...calendarBase,
  };
}

export function normalizeTemporaryOverride(
  raw: {
    everyMinutes?: number;
    intervalMinutes?: number;
    expiresAt: string | Date;
    reason?: string;
  },
  timezone = DEFAULT_TIMEZONE,
): MemoTemporaryOverride {
  const everyRaw = Number(raw.everyMinutes ?? raw.intervalMinutes);
  if (!Number.isFinite(everyRaw) || everyRaw <= 0) {
    throw new TypeError('Temporary override requires a positive everyMinutes');
  }
  const clamped = Math.round(clampNumber(everyRaw, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES));
  const expiresAt = parseTimestampToUtcIso(raw.expiresAt, timezone);
  return {
    everyMinutes: clamped,
    intervalMinutes: clamped,
    expiresAt,
    ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim() } : {}),
  };
}

export function getActiveOverride(
  override: MemoTemporaryOverride | null | undefined,
  now: Date,
): MemoTemporaryOverride | null {
  if (!override || typeof override.expiresAt !== 'string') return null;
  const expiresMs = Date.parse(override.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) return null;
  return override;
}

export function resolveEffectiveIntervalMinutes(
  plan: Pick<MemoPlanRecord, 'rule' | 'override' | 'unansweredStreak'>,
  now: Date,
): { everyMinutes: number; rollToNextMorning: boolean; overrideActive: boolean } {
  const baseRaw = Number(plan.rule.everyMinutes ?? plan.rule.intervalMinutes ?? 60);
  const base = Math.round(clampNumber(baseRaw, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES));
  const activeOverride = getActiveOverride(plan.override, now);
  const overrideVal = activeOverride
    ? Number(activeOverride.everyMinutes ?? activeOverride.intervalMinutes)
    : NaN;
  const overrideActive = Number.isFinite(overrideVal) && overrideVal > 0;
  let effective = overrideActive
    ? Math.round(clampNumber(overrideVal, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES))
    : base;

  const maxUnanswered = Math.max(
    1,
    Math.trunc(Number(plan.rule.maxUnanswered ?? plan.rule.maxUnansweredStreak ?? DEFAULT_MAX_UNANSWERED)),
  );
  const backoffMax = Math.round(
    clampNumber(
      Number(plan.rule.backoffMaxMinutes ?? plan.rule.maxIntervalMinutes ?? DEFAULT_BACKOFF_MAX_MINUTES),
      effective,
      MAX_INTERVAL_MINUTES,
    ),
  );
  const streak = Math.max(0, Math.trunc(plan.unansweredStreak || 0));

  if (streak >= maxUnanswered) {
    const excess = streak - maxUnanswered;
    if (excess >= 2) {
      return { everyMinutes: backoffMax, rollToNextMorning: true, overrideActive };
    }
    const multiplier = Math.pow(2, excess + 1);
    effective = Math.min(backoffMax, Math.round(effective * multiplier));
  }

  return { everyMinutes: effective, rollToNextMorning: false, overrideActive };
}

function snapToIntervalActiveWindow(
  candidateMs: number,
  activeStartLocal: string,
  activeEndLocal: string,
  timezone: string,
  forceNextMorning: boolean,
): number {
  const startHm = parseLocalHm(activeStartLocal);
  const endHm = parseLocalHm(activeEndLocal);
  const startMin = startHm.hour * 60 + startHm.minute;
  const endMin = endHm.hour * 60 + endHm.minute;

  const local = getLocalDateTimeParts(new Date(candidateMs), timezone);
  const localMin = local.hour * 60 + local.minute;

  if (forceNextMorning) {
    const nextDay = localMin < startMin ? local : addLocalDays(local, 1);
    return localDayHmToUtcMs(nextDay, startHm.hour, startHm.minute, timezone);
  }

  if (startMin === endMin) {
    return candidateMs;
  }

  if (startMin < endMin) {
    if (localMin < startMin) {
      return localDayHmToUtcMs(local, startHm.hour, startHm.minute, timezone);
    }
    if (localMin > endMin) {
      return localDayHmToUtcMs(addLocalDays(local, 1), startHm.hour, startHm.minute, timezone);
    }
    return candidateMs;
  }

  if (localMin > endMin && localMin < startMin) {
    return localDayHmToUtcMs(local, startHm.hour, startHm.minute, timezone);
  }
  return candidateMs;
}

export function computeNextOccurrence(
  plan: Pick<
    MemoPlanRecord,
    'scheduleKind' | 'timeMode' | 'timezone' | 'rule' | 'override' | 'unansweredStreak' | 'intent'
  > & { metadata?: Record<string, unknown> },
  now: Date,
  nextSeq: number,
  options: ComputeOccurrenceOptions = {},
): ComputedOccurrence | null {
  const tz = assertValidTimeZone(plan.timezone || DEFAULT_TIMEZONE);
  const rule = normalizePlanRule(plan.scheduleKind, plan.timeMode, plan.rule, tz);
  const graceMs = rule.graceMinutes * 60_000;
  const untilAtMs = rule.untilAt ? Date.parse(rule.untilAt) : null;

  if (rule.maxOccurrences !== null && rule.maxOccurrences !== undefined) {
    const completedRaw =
      options.completedOccurrences !== undefined
        ? options.completedOccurrences
        : typeof plan.metadata?.completedOccurrences === 'number'
          ? plan.metadata.completedOccurrences
          : null;
    if (completedRaw !== null && Number.isFinite(completedRaw)) {
      if (Math.trunc(completedRaw) >= rule.maxOccurrences) {
        return null;
      }
    } else if (nextSeq > rule.maxOccurrences) {
      return null;
    }
  }

  const rng = options.rng ?? Math.random;
  const tickIntervalMs = options.tickIntervalMs ?? 60_000;

  if (plan.scheduleKind === 'interval') {
    const anchor = options.anchorDate ?? now;
    const resolved = resolveEffectiveIntervalMinutes(plan, anchor);
    const activeStartLocal = rule.activeStartLocal ?? DEFAULT_INTERVAL_ACTIVE_START;
    const activeEndLocal = rule.activeEndLocal ?? DEFAULT_INTERVAL_ACTIVE_END;

    let everyMinutes = resolved.everyMinutes;
    let rollToNextMorning = resolved.rollToNextMorning;
    let rawCandidateMs = anchor.getTime() + everyMinutes * 60_000;
    let snappedMs = snapToIntervalActiveWindow(
      rawCandidateMs,
      activeStartLocal,
      activeEndLocal,
      tz,
      rollToNextMorning,
    );

    if (resolved.overrideActive && plan.override?.expiresAt) {
      const overrideExpiresMs = Date.parse(plan.override.expiresAt);
      if (Number.isFinite(overrideExpiresMs) && snappedMs >= overrideExpiresMs) {
        const baseResolved = resolveEffectiveIntervalMinutes(
          { ...plan, override: null },
          anchor,
        );
        everyMinutes = baseResolved.everyMinutes;
        rollToNextMorning = baseResolved.rollToNextMorning;
        rawCandidateMs = Math.max(
          anchor.getTime() + everyMinutes * 60_000,
          overrideExpiresMs,
        );
        snappedMs = snapToIntervalActiveWindow(
          rawCandidateMs,
          activeStartLocal,
          activeEndLocal,
          tz,
          rollToNextMorning,
        );
      }
    }

    if (options.skipLocalDates && options.skipLocalDates.size > 0) {
      const startHm = parseLocalHm(activeStartLocal);
      let guard = 0;
      while (guard < 400) {
        const candidateDate = formatLocalDateKey(new Date(snappedMs), tz);
        if (!options.skipLocalDates.has(candidateDate)) {
          break;
        }
        const nextDay = addLocalDays(getLocalDateTimeParts(new Date(snappedMs), tz), 1);
        snappedMs = localDayHmToUtcMs(nextDay, startHm.hour, startHm.minute, tz);
        guard += 1;
      }
      if (guard >= 400) {
        return null;
      }
    }

    if (untilAtMs !== null && Number.isFinite(untilAtMs) && snappedMs > untilAtMs) {
      return null;
    }

    const fireIso = new Date(snappedMs).toISOString();
    const expiresIso = new Date(snappedMs + graceMs).toISOString();
    const localDate = formatLocalDateKey(new Date(snappedMs), tz);

    return {
      occurrenceSeq: nextSeq,
      timeMode: 'exact',
      targetAt: fireIso,
      windowStart: fireIso,
      windowEnd: fireIso,
      randomFireAt: fireIso,
      expiresAt: expiresIso,
      nextCheckAt: fireIso,
      localDate,
      effectiveEveryMinutes: everyMinutes,
    };
  }

  const anchor = options.anchorDate ?? now;
  const anchorMs = anchor.getTime();
  const localAnchor = getLocalDateTimeParts(anchor, tz);
  const weekdaysSet =
    plan.scheduleKind === 'weekly' && Array.isArray(rule.weekdays)
      ? new Set(rule.weekdays)
      : null;

  for (let offset = 0; offset <= 400; offset += 1) {
    const day = addLocalDays(localAnchor, offset);
    const localDate = formatDatePartsKey(day);

    if (options.minLocalDate && localDate < options.minLocalDate) {
      continue;
    }
    if (options.skipLocalDates?.has(localDate)) {
      continue;
    }
    if (weekdaysSet && !weekdaysSet.has(localDateIsoWeekday(day))) {
      continue;
    }

    if (plan.timeMode === 'exact') {
      const hm = parseLocalHm(rule.targetLocal ?? rule.time ?? '09:00');
      const targetMs = localDayHmToUtcMs(day, hm.hour, hm.minute, tz);
      if (options.isInitial ? targetMs < anchorMs : targetMs <= anchorMs) {
        continue;
      }
      if (untilAtMs !== null && Number.isFinite(untilAtMs) && targetMs > untilAtMs) {
        return null;
      }
      const targetIso = new Date(targetMs).toISOString();
      const expiresIso = new Date(targetMs + graceMs).toISOString();
      return {
        occurrenceSeq: nextSeq,
        timeMode: 'exact',
        targetAt: targetIso,
        windowStart: targetIso,
        windowEnd: targetIso,
        randomFireAt: targetIso,
        expiresAt: expiresIso,
        nextCheckAt: targetIso,
        localDate,
      };
    }

    const startHm = parseLocalHm(rule.windowStartLocal ?? rule.windowStartTime ?? '09:00');
    const endHm = parseLocalHm(rule.windowEndLocal ?? rule.windowEndTime ?? '10:00');
    const startMs = localDayHmToUtcMs(day, startHm.hour, startHm.minute, tz);
    const endDay =
      endHm.hour * 60 + endHm.minute > startHm.hour * 60 + startHm.minute
        ? day
        : addLocalDays(day, 1);
    const endMs = localDayHmToUtcMs(endDay, endHm.hour, endHm.minute, tz);

    if (endMs <= anchorMs) {
      continue;
    }
    const effectiveStartMs = Math.max(startMs, anchorMs);
    if (endMs - effectiveStartMs < 60_000) {
      continue;
    }
    const fireIso = pickRandomFireAt(
      new Date(effectiveStartMs),
      new Date(endMs),
      rng,
      tickIntervalMs,
    );
    const fireMs = Date.parse(fireIso);
    if (untilAtMs !== null && Number.isFinite(untilAtMs) && fireMs > untilAtMs) {
      return null;
    }
    const intent: MemoIntent = plan.intent === 'ambient' ? 'ambient' : 'explicit';
    const expiresMs = intent === 'explicit' ? Math.max(endMs, fireMs + graceMs) : endMs;

    return {
      occurrenceSeq: nextSeq,
      timeMode: 'window',
      targetAt: fireIso,
      windowStart: new Date(startMs).toISOString(),
      windowEnd: new Date(endMs).toISOString(),
      randomFireAt: fireIso,
      expiresAt: new Date(expiresMs).toISOString(),
      nextCheckAt: fireIso,
      localDate,
    };
  }

  return null;
}

export function nextLocalDateKey(localDate: string): string {
  const parsed = parseLocalDateKey(localDate);
  if (!parsed) return localDate;
  return formatDatePartsKey(addLocalDays(parsed, 1));
}

export function planOccurrenceIdempotencyKey(planId: string, occurrenceSeq: number): string {
  return `plan:${planId}:occ:${occurrenceSeq}`;
}

export function planOccurrenceDeliveryKey(
  planId: string,
  occurrenceSeq: number,
  planRevision = 1,
): string {
  return `plan:${planId}:occ:${occurrenceSeq}:rev:${planRevision}`;
}

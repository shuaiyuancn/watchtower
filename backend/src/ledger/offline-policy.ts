import {
  ChildPolicy,
  OfflineCurfewWindow,
  OfflineDayAllowance,
  OfflineLockReason,
  OfflinePolicy,
  UsageSummary
} from '../types.js';
import { getBaseDailyLimitSeconds, getBedtimeWindow } from './rules.js';
import { localDateForTimeZone, parseFixedOffsetMinutes } from './timezone.js';

export const OFFLINE_POLICY_DAYS = 14;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const SEGMENT_SCAN_STEP_MS = 12 * HOUR_MS;

const OFFLINE_REPORT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_OFFLINE_REPORT_ENTRIES = 14;
const OFFLINE_REPORT_FUTURE_SLACK_MS = 5 * MINUTE_MS;
const OFFLINE_REPORT_MAX_AGE_MS = 15 * DAY_MS;
const MAX_SECONDS_PER_DAY = 86400;

export interface BuildOfflinePolicyInput {
  policy: Pick<
    ChildPolicy,
    | 'dailyGlobalLimitSeconds'
    | 'dailyLimitsByWeekday'
    | 'emergencyLock'
    | 'bonusSecondsToday'
    | 'bonusDate'
    | 'bedtime'
  > | null;
  manualLock: boolean;
  usageToday: Pick<UsageSummary, 'totalActiveSeconds'> | null;
  timeZone: string;
  nowMs?: number;
}

interface OffsetSegment {
  startUtcMs: number;
  endUtcMs: number;
  offsetMs: number;
}

/**
 * Determine the lock reason that applies immediately offline, matching the
 * precedence in evaluateEnforcement (emergency lock before manual lock).
 */
export function getOfflineLockReason(
  policy: Pick<ChildPolicy, 'emergencyLock'> | null,
  manualLock: boolean
): OfflineLockReason | null {
  if (policy?.emergencyLock) return 'EMERGENCY_LOCK';
  if (manualLock) return 'MANUAL_LOCK';
  return null;
}

/**
 * UTC offset in milliseconds at a whole-minute UTC instant.
 */
function getOffsetMsAtMinute(timeZone: string, utcMinuteMs: number): number {
  return localDateForTimeZone(timeZone, utcMinuteMs).getTime() - utcMinuteMs;
}

/**
 * Partition [startUtcMs, endUtcMs) into maximal intervals over which `timeZone`
 * has a constant UTC offset. For fixed offsets this is a single segment; for
 * IANA zones with a DST transition inside the range, the transition minute is
 * located by binary search.
 */
function buildConstantOffsetSegments(
  timeZone: string,
  startUtcMs: number,
  endUtcMs: number
): OffsetSegment[] {
  const fixedMin = parseFixedOffsetMinutes(timeZone);
  if (fixedMin !== null) {
    return [{ startUtcMs, endUtcMs, offsetMs: fixedMin * MINUTE_MS }];
  }

  const scanStart = Math.floor(startUtcMs / MINUTE_MS) * MINUTE_MS;
  const scanEnd = Math.ceil(endUtcMs / MINUTE_MS) * MINUTE_MS;

  const segments: OffsetSegment[] = [];
  let segStart = startUtcMs;
  let prevT = scanStart;
  let prevOff = getOffsetMsAtMinute(timeZone, prevT);

  while (prevT < scanEnd) {
    const nextT = Math.min(prevT + SEGMENT_SCAN_STEP_MS, scanEnd);
    const nextOff = getOffsetMsAtMinute(timeZone, nextT);

    if (nextOff !== prevOff) {
      let lo = prevT;
      let hi = nextT;
      while (hi - lo > MINUTE_MS) {
        const mid = lo + Math.floor((hi - lo) / (2 * MINUTE_MS)) * MINUTE_MS;
        if (getOffsetMsAtMinute(timeZone, mid) === prevOff) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      // `hi` is the first whole UTC minute where the new offset is active.
      if (hi > segStart) {
        segments.push({ startUtcMs: segStart, endUtcMs: hi, offsetMs: prevOff });
      }
      segStart = hi;
      prevOff = nextOff;
    }

    prevT = nextT;
  }

  if (endUtcMs > segStart) {
    segments.push({ startUtcMs: segStart, endUtcMs, offsetMs: prevOff });
  }

  return segments;
}

/**
 * Earliest UTC instant whose local wall-clock time in `segments` is >= targetLocalMs.
 * Handles normal times, fall-back (returns the first occurrence), and spring-forward
 * gaps (returns the exact transition instant).
 */
function findEarliestUtcForLocal(segments: OffsetSegment[], targetLocalMs: number): number {
  for (const seg of segments) {
    const segLocalStart = seg.startUtcMs + seg.offsetMs;
    const segLocalEnd = seg.endUtcMs + seg.offsetMs;
    if (segLocalEnd > targetLocalMs) {
      if (targetLocalMs >= segLocalStart) {
        return targetLocalMs - seg.offsetMs;
      }
      return seg.startUtcMs;
    }
  }
  const last = segments[segments.length - 1];
  return targetLocalMs - last.offsetMs;
}

/**
 * Compute sorted, merged UTC curfew windows over [windowStartUtc, windowEndUtc)
 * that agree with `isBedtimeActive(policy, localDateForTimeZone(tz, t))` at
 * every minute, including across DST spring-forward and fall-back transitions.
 */
function buildCurfews(
  policy: Pick<ChildPolicy, 'bedtime'>,
  segments: OffsetSegment[],
  todayLocalMidnightMs: number,
  windowStartUtc: number,
  windowEndUtc: number
): OfflineCurfewWindow[] {
  if (!policy.bedtime || !policy.bedtime.enabled) {
    return [];
  }

  const raw: OfflineCurfewWindow[] = [];

  for (const seg of segments) {
    const sStart = Math.max(seg.startUtcMs, windowStartUtc);
    const sEnd = Math.min(seg.endUtcMs, windowEndUtc);
    if (sStart >= sEnd) continue;

    const localFrom = sStart + seg.offsetMs;
    const localUntil = sEnd + seg.offsetMs;

    const firstDayIdx = Math.floor((localFrom - todayLocalMidnightMs) / DAY_MS);
    const lastDayIdx = Math.floor((localUntil - 1 - todayLocalMidnightMs) / DAY_MS);

    for (let dIdx = firstDayIdx; dIdx <= lastDayIdx; dIdx++) {
      const dayMidnightLocal = todayLocalMidnightMs + dIdx * DAY_MS;
      const weekday = new Date(dayMidnightLocal).getUTCDay();

      // 1. Morning tail of the overnight curfew that started yesterday.
      const yesterday = getBedtimeWindow(policy, (weekday + 6) % 7);
      const yStart = yesterday.startHour * 60 + yesterday.startMinute;
      const yEnd = yesterday.endHour * 60 + yesterday.endMinute;
      if (yStart > yEnd && yEnd > 0) {
        const ivFrom = Math.max(dayMidnightLocal, localFrom);
        const ivUntil = Math.min(dayMidnightLocal + yEnd * MINUTE_MS, localUntil);
        if (ivFrom < ivUntil) {
          raw.push({ from: ivFrom - seg.offsetMs, until: ivUntil - seg.offsetMs });
        }
      }

      // 2. Curfew that starts today (overnight evening part or same-day window).
      const today = getBedtimeWindow(policy, weekday);
      const tStart = today.startHour * 60 + today.startMinute;
      const tEnd = today.endHour * 60 + today.endMinute;
      if (tStart > tEnd) {
        const ivFrom = Math.max(dayMidnightLocal + tStart * MINUTE_MS, localFrom);
        const ivUntil = Math.min(dayMidnightLocal + DAY_MS, localUntil);
        if (ivFrom < ivUntil) {
          raw.push({ from: ivFrom - seg.offsetMs, until: ivUntil - seg.offsetMs });
        }
      } else if (tStart < tEnd) {
        const ivFrom = Math.max(dayMidnightLocal + tStart * MINUTE_MS, localFrom);
        const ivUntil = Math.min(dayMidnightLocal + tEnd * MINUTE_MS, localUntil);
        if (ivFrom < ivUntil) {
          raw.push({ from: ivFrom - seg.offsetMs, until: ivUntil - seg.offsetMs });
        }
      }
    }
  }

  if (raw.length === 0) return [];

  raw.sort((a, b) => a.from - b.from || a.until - b.until);

  const merged: OfflineCurfewWindow[] = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr.from <= prev.until) {
      if (curr.until > prev.until) {
        prev.until = curr.until;
      }
    } else {
      merged.push(curr);
    }
  }

  return merged;
}

/**
 * Build the 14-day offline enforcement policy snapshot sent to clients in
 * HEARTBEAT_ACK. Pure function: all times are UTC epoch milliseconds.
 */
export function buildOfflinePolicy(input: BuildOfflinePolicyInput): OfflinePolicy {
  const { policy, manualLock, usageToday, timeZone } = input;
  const nowMs = input.nowMs ?? Date.now();

  const localNow = localDateForTimeZone(timeZone, nowMs);
  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const day = localNow.getUTCDate();
  const todayLocalMidnightMs = Date.UTC(year, month, day);
  const todayStr = localNow.toISOString().split('T')[0];

  // Cover all 15 local midnights (days 0..14) with margin for UTC-14..UTC+14.
  const scanStartUtc = todayLocalMidnightMs - 15 * HOUR_MS;
  const scanEndUtc = todayLocalMidnightMs + OFFLINE_POLICY_DAYS * DAY_MS + 15 * HOUR_MS;
  const segments = buildConstantOffsetSegments(timeZone, scanStartUtc, scanEndUtc);

  const dayStarts: number[] = [];
  for (let i = 0; i <= OFFLINE_POLICY_DAYS; i++) {
    dayStarts.push(findEarliestUtcForLocal(segments, todayLocalMidnightMs + i * DAY_MS));
  }

  const locked = getOfflineLockReason(policy, manualLock);

  const bonusToday =
    policy && (!policy.bonusDate || policy.bonusDate === todayStr)
      ? (policy.bonusSecondsToday || 0)
      : 0;
  const usedToday = usageToday?.totalActiveSeconds ?? 0;

  const days: OfflineDayAllowance[] = [];
  for (let i = 0; i < OFFLINE_POLICY_DAYS; i++) {
    const from = dayStarts[i];
    const until = dayStarts[i + 1];

    let remainingSeconds: number | null = null;
    if (policy) {
      const dayLocalDate = new Date(todayLocalMidnightMs + i * DAY_MS);
      const baseLimit = getBaseDailyLimitSeconds(policy, dayLocalDate);
      if (baseLimit > 0) {
        if (i === 0) {
          const effective = baseLimit + bonusToday;
          remainingSeconds = Math.max(0, Math.ceil(effective - usedToday));
        } else {
          remainingSeconds = Math.ceil(baseLimit);
        }
      }
    }

    days.push({ from, until, remainingSeconds });
  }

  const curfews = policy
    ? buildCurfews(policy, segments, todayLocalMidnightMs, dayStarts[0], dayStarts[OFFLINE_POLICY_DAYS])
    : [];

  return {
    generatedAt: nowMs,
    expiresAt: days[days.length - 1].until,
    locked,
    curfews,
    days
  };
}

export type ValidatedOfflineReport =
  | { id: string; valid: true; byDate: Map<string, number> }
  | { id: string; valid: false };

/**
 * Validate an untrusted `offlineReport` payload from a client heartbeat.
 *
 * Returns `null` when `raw` has no valid `id` (do not echo, do not apply).
 * Returns `{ id, valid: false }` when `id` is valid but the report body is
 * invalid (echo `id` so the client stops resending, do not apply).
 * Returns `{ id, valid: true, byDate }` when the report is valid and merged
 * per local date (each date guaranteed <= 86400s).
 */
export function validateOfflineReport(
  raw: unknown,
  nowMs: number,
  resolveDate: (atMs: number) => string
): ValidatedOfflineReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !OFFLINE_REPORT_ID_RE.test(obj.id)) {
    return null;
  }
  const id = obj.id;

  if (!Array.isArray(obj.days) || obj.days.length > MAX_OFFLINE_REPORT_ENTRIES) {
    return { id, valid: false };
  }

  const minAt = nowMs - OFFLINE_REPORT_MAX_AGE_MS;
  const maxAt = nowMs + OFFLINE_REPORT_FUTURE_SLACK_MS;
  const byDate = new Map<string, number>();

  for (const entry of obj.days) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { id, valid: false };
    }
    const { at, seconds } = entry as Record<string, unknown>;
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
      return { id, valid: false };
    }
    if (
      typeof seconds !== 'number' ||
      !Number.isSafeInteger(seconds) ||
      seconds < 0 ||
      seconds > MAX_SECONDS_PER_DAY
    ) {
      return { id, valid: false };
    }
    if (at < minAt || at > maxAt) {
      return { id, valid: false };
    }

    const date = resolveDate(at);
    const merged = (byDate.get(date) ?? 0) + seconds;
    if (merged > MAX_SECONDS_PER_DAY) {
      return { id, valid: false };
    }
    byDate.set(date, merged);
  }

  return { id, valid: true, byDate };
}

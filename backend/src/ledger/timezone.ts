/**
 * Time zone helpers for child day boundaries and bedtime schedules.
 *
 * Accepts both IANA time zone names (e.g. "America/Los_Angeles", "Asia/Shanghai",
 * "UTC") and fixed UTC offsets (e.g. "UTC+08:00", "UTC-05:00", "+05:30").
 */

const FIXED_OFFSET_RE = /^(?:UTC|GMT)?([+-])(\d{2}):?(\d{2})$/i;
const MAX_OFFSET_MINUTES = 14 * 60; // UTC-14:00 to UTC+14:00

/**
 * Format a UTC offset in minutes (e.g. +480, -300, +330) as a readable fixed
 * time zone string ("UTC", "UTC+08:00", "UTC-05:00", "UTC+05:30").
 */
export function offsetMinutesToTimeZone(offsetMinutes: number): string {
  if (!Number.isFinite(offsetMinutes)) return 'UTC';
  const clamped = Math.max(-MAX_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, Math.round(offsetMinutes)));
  if (clamped === 0) return 'UTC';
  const sign = clamped > 0 ? '+' : '-';
  const abs = Math.abs(clamped);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return `UTC${sign}${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

/**
 * Parse a fixed UTC offset string ("UTC", "GMT", "UTC+08:00", "+05:30", etc.)
 * into offset minutes from UTC, or null if the string is not a fixed offset.
 */
export function parseFixedOffsetMinutes(tz: string): number | null {
  const trimmed = tz.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === 'UTC' || upper === 'GMT') return 0;

  const match = FIXED_OFFSET_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '+' ? 1 : -1;
  const hours = parseInt(match[2], 10);
  const minutes = parseInt(match[3], 10);
  if (hours > 14 || minutes > 59) return null;
  const total = sign * (hours * 60 + minutes);
  if (Math.abs(total) > MAX_OFFSET_MINUTES) return null;
  return total;
}

/**
 * True when `tz` is either a valid fixed UTC offset or an IANA time zone
 * recognised by the runtime's Intl implementation.
 */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string') return false;
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (parseFixedOffsetMinutes(trimmed) !== null) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
    if (formatterCache.size > 100) {
      formatterCache.clear();
    }
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Return a Date shifted so that its UTC getters (getUTCFullYear, getUTCDay,
 * getUTCHours, getUTCMinutes, toISOString().split('T')[0], ...) reflect the
 * wall-clock time in `timeZone` at instant `nowMs`.
 *
 * This matches how rules.ts evaluates bedtime curfews and weekday schedules.
 */
export function localDateForTimeZone(timeZone: string, nowMs: number = Date.now()): Date {
  const fixed = parseFixedOffsetMinutes(timeZone);
  if (fixed !== null) {
    return new Date(nowMs + fixed * 60000);
  }
  try {
    const parts = getFormatter(timeZone).formatToParts(new Date(nowMs));
    let year = 1970;
    let month = 1;
    let day = 1;
    let hour = 0;
    let minute = 0;
    let second = 0;
    for (const p of parts) {
      switch (p.type) {
        case 'year': year = parseInt(p.value, 10); break;
        case 'month': month = parseInt(p.value, 10); break;
        case 'day': day = parseInt(p.value, 10); break;
        case 'hour': hour = parseInt(p.value, 10) % 24; break;
        case 'minute': minute = parseInt(p.value, 10); break;
        case 'second': second = parseInt(p.value, 10); break;
      }
    }
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  } catch {
    return new Date(nowMs);
  }
}

/** Local YYYY-MM-DD string for `timeZone` at instant `nowMs`. */
export function localTodayForTimeZone(timeZone: string, nowMs: number = Date.now()): string {
  return localDateForTimeZone(timeZone, nowMs).toISOString().split('T')[0];
}

/**
 * Infer a device's whole-hour UTC offset in minutes from a legacy
 * app_activity_logs row (which stored UTC `timestamp` alongside device-local
 * `date` and `hour`). Returns null if the row cannot be parsed sensibly.
 */
export function inferOffsetMinutesFromActivityLog(
  timestampIso: string,
  localDate: string,
  localHour: number
): number | null {
  const ts = new Date(timestampIso);
  if (Number.isNaN(ts.getTime())) return null;
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!dateParts) return null;
  if (!Number.isInteger(localHour) || localHour < 0 || localHour > 23) return null;

  const year = parseInt(dateParts[1], 10);
  const month = parseInt(dateParts[2], 10);
  const day = parseInt(dateParts[3], 10);

  const utcHourMs = Date.UTC(
    ts.getUTCFullYear(),
    ts.getUTCMonth(),
    ts.getUTCDate(),
    ts.getUTCHours()
  );
  const localHourMs = Date.UTC(year, month - 1, day, localHour);
  const offsetMin = Math.round((localHourMs - utcHourMs) / 60000);
  if (Math.abs(offsetMin) > MAX_OFFSET_MINUTES) return null;
  return offsetMin;
}

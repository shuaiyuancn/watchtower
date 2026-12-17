import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';
import type { WebSocket } from 'ws';

vi.mock('../notify/slack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notify/slack.js')>();
  return {
    ...actual,
    notifySlack: vi.fn(),
    slackEnabled: () => true
  };
});
vi.mock('../release/latest.js', () => ({
  getLatestBinaryHash: vi.fn(async () => null),
  compareToLatest: vi.fn(() => null)
}));

import * as offlinePolicyMod from '../ledger/offline-policy.js';
import {
  buildOfflinePolicy,
  OFFLINE_POLICY_DAYS,
  validateOfflineReport
} from '../ledger/offline-policy.js';
import { createDefaultChildPolicy, isBedtimeActive } from '../ledger/rules.js';
import { localDateForTimeZone } from '../ledger/timezone.js';
import { WatchtowerStore } from '../ledger/store.js';
import { WebSocketHub, OFFLINE_POLICY_SEND_INTERVAL_MS } from '../ws/hub.js';
import { ChildPolicy, OfflineCurfewWindow } from '../types.js';

class FakeSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: any[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  receive(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
}

function isInCurfews(curfews: OfflineCurfewWindow[], utcMs: number): boolean {
  for (const w of curfews) {
    if (utcMs >= w.from && utcMs < w.until) return true;
  }
  return false;
}

function assertSortedAndMerged(curfews: OfflineCurfewWindow[]): void {
  for (let i = 0; i < curfews.length; i++) {
    expect(curfews[i].from).toBeLessThan(curfews[i].until);
    if (i > 0) {
      // Strictly separated (touching or overlapping windows must have been merged)
      expect(curfews[i - 1].until).toBeLessThan(curfews[i].from);
    }
  }
}

function assertAgreesWithIsBedtimeActive(
  policy: ChildPolicy,
  timeZone: string,
  nowMs: number,
  stepMinutes: number = 1
): void {
  const offline = buildOfflinePolicy({
    policy,
    manualLock: false,
    usageToday: null,
    timeZone,
    nowMs
  });

  expect(offline.generatedAt).toBe(nowMs);
  expect(offline.days).toHaveLength(OFFLINE_POLICY_DAYS);
  expect(offline.expiresAt).toBe(offline.days[offline.days.length - 1].until);
  assertSortedAndMerged(offline.curfews);

  // Days must be contiguous and partition [day0.from, expiresAt).
  for (let i = 1; i < offline.days.length; i++) {
    expect(offline.days[i].from).toBe(offline.days[i - 1].until);
  }
  expect(nowMs).toBeGreaterThanOrEqual(offline.days[0].from);
  expect(nowMs).toBeLessThan(offline.days[0].until);

  const stepMs = stepMinutes * 60_000;
  for (let t = offline.days[0].from; t < offline.expiresAt; t += stepMs) {
    const expected = isBedtimeActive(policy, localDateForTimeZone(timeZone, t));
    const actual = isInCurfews(offline.curfews, t);
    if (actual !== expected) {
      throw new Error(
        `Mismatch at ${new Date(t).toISOString()} in ${timeZone}: ` +
        `offline=${actual} vs isBedtimeActive=${expected}`
      );
    }
  }
}

describe('buildOfflinePolicy — curfew agreement with isBedtimeActive', () => {
  const overnightPolicy: ChildPolicy = {
    ...createDefaultChildPolicy(),
    bedtime: {
      enabled: true,
      startHour: 21,
      startMinute: 30,
      endHour: 7,
      endMinute: 15
    }
  };

  const weekdayOverridePolicy: ChildPolicy = {
    ...createDefaultChildPolicy(),
    bedtime: {
      enabled: true,
      startHour: 21,
      startMinute: 0,
      endHour: 7,
      endMinute: 0,
      byWeekday: [
        // Sun: same-day afternoon + morning tail from Sat
        { startHour: 13, startMinute: 0, endHour: 15, endMinute: 30 },
        // Mon: default
        null,
        // Tue: empty (start === end)
        { startHour: 20, startMinute: 0, endHour: 20, endMinute: 0 },
        // Wed: touches/overlaps with Thu morning
        { startHour: 22, startMinute: 0, endHour: 8, endMinute: 0 },
        // Thu: same-day starting inside Wed's overnight tail (06:00-10:00)
        { startHour: 6, startMinute: 0, endHour: 10, endMinute: 0 },
        // Fri: late overnight
        { startHour: 23, startMinute: 0, endHour: 9, endMinute: 30 },
        // Sat: overnight
        { startHour: 22, startMinute: 30, endHour: 8, endMinute: 0 }
      ]
    }
  };

  it('agrees at every minute over 14 days across Europe/London spring-forward DST', () => {
    // Europe/London springs forward on 2026-03-29 01:00 UTC (01:00 -> 02:00)
    const nowMs = Date.parse('2026-03-25T14:22:00Z');
    assertAgreesWithIsBedtimeActive(overnightPolicy, 'Europe/London', nowMs, 1);
    assertAgreesWithIsBedtimeActive(weekdayOverridePolicy, 'Europe/London', nowMs, 1);

    // Check the 23-hour day on 2026-03-29 (day index 4: Mar 25, 26, 27, 28, 29)
    const offline = buildOfflinePolicy({
      policy: overnightPolicy,
      manualLock: false,
      usageToday: null,
      timeZone: 'Europe/London',
      nowMs
    });
    expect(offline.days[4].until - offline.days[4].from).toBe(23 * 3600_000);
  });

  it('agrees at every minute over 14 days across Europe/London fall-back DST', () => {
    // Europe/London falls back on 2026-10-25 01:00 UTC (02:00 -> 01:00)
    const nowMs = Date.parse('2026-10-21T02:30:00Z'); // during yesterday's active curfew!
    assertAgreesWithIsBedtimeActive(overnightPolicy, 'Europe/London', nowMs, 1);
    assertAgreesWithIsBedtimeActive(weekdayOverridePolicy, 'Europe/London', nowMs, 1);

    // Check the 25-hour day on 2026-10-25 (day index 4: Oct 21, 22, 23, 24, 25)
    const offline = buildOfflinePolicy({
      policy: overnightPolicy,
      manualLock: false,
      usageToday: null,
      timeZone: 'Europe/London',
      nowMs
    });
    expect(offline.days[4].until - offline.days[4].from).toBe(25 * 3600_000);
    // Active now (03:30 BST is inside yesterday's 21:30-07:15 overnight window)
    expect(isInCurfews(offline.curfews, nowMs)).toBe(true);
  });

  it('agrees at every minute across America/New_York spring-forward and fall-back DST', () => {
    // America/New_York springs forward 2026-03-08 07:00 UTC (02:00 -> 03:00)
    assertAgreesWithIsBedtimeActive(
      weekdayOverridePolicy,
      'America/New_York',
      Date.parse('2026-03-04T18:00:00Z'),
      1
    );
    // America/New_York falls back 2026-11-01 06:00 UTC (02:00 -> 01:00)
    assertAgreesWithIsBedtimeActive(
      weekdayOverridePolicy,
      'America/New_York',
      Date.parse('2026-10-28T18:00:00Z'),
      1
    );
  });

  it('handles curfews starting, ending, or contained inside a skipped DST hour (spring-forward)', () => {
    // Europe/London 2026-03-29 skips 01:00..01:59
    const nowMs = Date.parse('2026-03-28T12:00:00Z');

    // Starts in skipped hour (01:30 - 03:00)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 1, startMinute: 30, endHour: 3, endMinute: 0 } },
      'Europe/London',
      nowMs,
      1
    );
    // Ends in skipped hour (22:00 - 01:30)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 22, startMinute: 0, endHour: 1, endMinute: 30 } },
      'Europe/London',
      nowMs,
      1
    );
    // Entirely inside skipped hour (01:15 - 01:45)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 1, startMinute: 15, endHour: 1, endMinute: 45 } },
      'Europe/London',
      nowMs,
      1
    );
  });

  it('handles curfews starting, ending, or contained inside a repeated DST hour (fall-back)', () => {
    // Europe/London 2026-10-25 repeats 01:00..01:59
    const nowMs = Date.parse('2026-10-24T12:00:00Z');

    // Ends in repeated hour (22:00 - 01:30)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 22, startMinute: 0, endHour: 1, endMinute: 30 } },
      'Europe/London',
      nowMs,
      1
    );
    // Starts in repeated hour (01:30 - 03:00)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 1, startMinute: 30, endHour: 3, endMinute: 0 } },
      'Europe/London',
      nowMs,
      1
    );
    // Entirely inside repeated hour (01:15 - 01:45)
    assertAgreesWithIsBedtimeActive(
      { ...createDefaultChildPolicy(), bedtime: { enabled: true, startHour: 1, startMinute: 15, endHour: 1, endMinute: 45 } },
      'Europe/London',
      nowMs,
      1
    );
  });

  it('agrees at every minute for fixed-offset zones (UTC, UTC+08:00, UTC-05:00, UTC+05:30)', () => {
    const nowMs = Date.parse('2026-06-15T10:00:00Z');
    for (const tz of ['UTC', 'UTC+08:00', 'UTC-05:00', 'UTC+05:30']) {
      assertAgreesWithIsBedtimeActive(weekdayOverridePolicy, tz, nowMs, 5);
    }
  });

  it('returns empty curfews when bedtime is disabled', () => {
    const policy = createDefaultChildPolicy();
    const offline = buildOfflinePolicy({
      policy,
      manualLock: false,
      usageToday: null,
      timeZone: 'UTC',
      nowMs: Date.parse('2026-06-15T10:00:00Z')
    });
    expect(offline.curfews).toEqual([]);
  });
});

describe('buildOfflinePolicy — remaining time, bonuses, weekday limits, locks, unlinked', () => {
  it('computes today remainingSeconds with positive and negative bonus, clamped at 0, and full base limit on later days', () => {
    // 2026-06-15 is a Monday (weekday 1)
    const nowMs = Date.parse('2026-06-15T12:00:00Z');

    // Positive bonus
    const pos = buildOfflinePolicy({
      policy: {
        ...createDefaultChildPolicy(),
        dailyGlobalLimitSeconds: 3600,
        bonusSecondsToday: 900,
        bonusDate: '2026-06-15'
      },
      manualLock: false,
      usageToday: { totalActiveSeconds: 1000 },
      timeZone: 'UTC',
      nowMs
    });
    expect(pos.days[0].remainingSeconds).toBe(3500); // 3600 + 900 - 1000
    for (let i = 1; i < 14; i++) {
      expect(pos.days[i].remainingSeconds).toBe(3600); // no bonus on later days
    }

    // Negative bonus pushing remaining to 0 (clamped, never negative)
    const neg = buildOfflinePolicy({
      policy: {
        ...createDefaultChildPolicy(),
        dailyGlobalLimitSeconds: 3600,
        bonusSecondsToday: -5000,
        bonusDate: '2026-06-15'
      },
      manualLock: false,
      usageToday: { totalActiveSeconds: 200 },
      timeZone: 'UTC',
      nowMs
    });
    expect(neg.days[0].remainingSeconds).toBe(0);
    expect(neg.days[1].remainingSeconds).toBe(3600);

    // Negative bonus leaving positive remaining
    const negPartial = buildOfflinePolicy({
      policy: {
        ...createDefaultChildPolicy(),
        dailyGlobalLimitSeconds: 3600,
        bonusSecondsToday: -1200,
        bonusDate: '2026-06-15'
      },
      manualLock: false,
      usageToday: { totalActiveSeconds: 400 },
      timeZone: 'UTC',
      nowMs
    });
    expect(negPartial.days[0].remainingSeconds).toBe(2000); // 3600 - 1200 - 400
  });

  it('respects per-weekday limits and returns null when base limit is 0', () => {
    // 2026-06-15 is Monday (1)
    const nowMs = Date.parse('2026-06-15T12:00:00Z');
    const policy: ChildPolicy = {
      ...createDefaultChildPolicy(),
      dailyGlobalLimitSeconds: 3600,
      // Sun=0 (unlimited/null), Mon=1800, Tue=null (default 3600), Wed=7200, Thu=0, Fri=5400, Sat=10800
      dailyLimitsByWeekday: [0, 1800, null, 7200, 0, 5400, 10800],
      bonusSecondsToday: 600,
      bonusDate: '2026-06-15'
    };

    const offline = buildOfflinePolicy({
      policy,
      manualLock: false,
      usageToday: { totalActiveSeconds: 300 },
      timeZone: 'UTC',
      nowMs
    });

    // Day 0 = Mon: 1800 + 600 - 300 = 2100
    expect(offline.days[0].remainingSeconds).toBe(2100);
    // Day 1 = Tue: default 3600
    expect(offline.days[1].remainingSeconds).toBe(3600);
    // Day 2 = Wed: 7200
    expect(offline.days[2].remainingSeconds).toBe(7200);
    // Day 3 = Thu: base 0 -> null
    expect(offline.days[3].remainingSeconds).toBeNull();
    // Day 4 = Fri: 5400
    expect(offline.days[4].remainingSeconds).toBe(5400);
    // Day 5 = Sat: 10800
    expect(offline.days[5].remainingSeconds).toBe(10800);
    // Day 6 = Sun: base 0 -> null
    expect(offline.days[6].remainingSeconds).toBeNull();
    // Day 7 = next Mon: 1800 (no bonus)
    expect(offline.days[7].remainingSeconds).toBe(1800);
  });

  it('returns empty curfews, 14 null days, and manual-only lock for an unlinked device', () => {
    const nowMs = Date.parse('2026-06-15T12:00:00Z');
    const unlocked = buildOfflinePolicy({
      policy: null,
      manualLock: false,
      usageToday: null,
      timeZone: 'UTC+08:00',
      nowMs
    });
    expect(unlocked.locked).toBeNull();
    expect(unlocked.curfews).toEqual([]);
    expect(unlocked.days).toHaveLength(14);
    expect(unlocked.days.every((d) => d.remainingSeconds === null)).toBe(true);

    const locked = buildOfflinePolicy({
      policy: null,
      manualLock: true,
      usageToday: null,
      timeZone: 'UTC+08:00',
      nowMs
    });
    expect(locked.locked).toBe('MANUAL_LOCK');
    expect(locked.curfews).toEqual([]);
    expect(locked.days.every((d) => d.remainingSeconds === null)).toBe(true);
  });

  it('gives EMERGENCY_LOCK precedence over MANUAL_LOCK', () => {
    const nowMs = Date.parse('2026-06-15T12:00:00Z');
    const both = buildOfflinePolicy({
      policy: { ...createDefaultChildPolicy(), emergencyLock: true },
      manualLock: true,
      usageToday: null,
      timeZone: 'UTC',
      nowMs
    });
    expect(both.locked).toBe('EMERGENCY_LOCK');

    const manualOnly = buildOfflinePolicy({
      policy: { ...createDefaultChildPolicy(), emergencyLock: false },
      manualLock: true,
      usageToday: null,
      timeZone: 'UTC',
      nowMs
    });
    expect(manualOnly.locked).toBe('MANUAL_LOCK');
  });
});

describe('validateOfflineReport — hostile input', () => {
  const nowMs = Date.parse('2026-06-15T12:00:00Z');
  const resolveDate = (ms: number) => new Date(ms).toISOString().split('T')[0];

  it('returns null (no echo) for non-objects or invalid ids', () => {
    expect(validateOfflineReport(null, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport('str', nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport(123, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport([], nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport({ id: '', days: [] }, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport({ id: 'a'.repeat(65), days: [] }, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport({ id: 'bad_id!', days: [] }, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport({ id: 'has space', days: [] }, nowMs, resolveDate)).toBeNull();
    expect(validateOfflineReport({ id: 42, days: [] }, nowMs, resolveDate)).toBeNull();
  });

  it('rejects invalid bodies while returning the valid id so it can be echoed', () => {
    const cases: unknown[] = [
      // days not an array
      { id: 'r1', days: 'nope' },
      // > 14 entries
      { id: 'r2', days: Array.from({ length: 15 }, () => ({ at: nowMs, seconds: 10 })) },
      // negative seconds
      { id: 'r3', days: [{ at: nowMs, seconds: -1 }] },
      // non-integer seconds
      { id: 'r4', days: [{ at: nowMs, seconds: 12.5 }] },
      // NaN / Infinity
      { id: 'r5', days: [{ at: nowMs, seconds: Number.NaN }] },
      { id: 'r6', days: [{ at: nowMs, seconds: Number.POSITIVE_INFINITY }] },
      // non-integer / negative at
      { id: 'r7', days: [{ at: nowMs + 0.5, seconds: 10 }] },
      { id: 'r8', days: [{ at: -100, seconds: 10 }] },
      // future beyond 5-minute slack
      { id: 'r9', days: [{ at: nowMs + 5 * 60_000 + 1, seconds: 10 }] },
      // older than 15 days
      { id: 'r10', days: [{ at: nowMs - 15 * 86400_000 - 1, seconds: 10 }] },
      // > 86400 seconds single entry
      { id: 'r11', days: [{ at: nowMs, seconds: 86401 }] },
      // > 86400 seconds after merging two entries for the same day
      {
        id: 'r12',
        days: [
          { at: Date.parse('2026-06-15T01:00:00Z'), seconds: 50000 },
          { at: Date.parse('2026-06-15T10:00:00Z'), seconds: 36401 }
        ]
      }
    ];

    for (const raw of cases) {
      const res = validateOfflineReport(raw, nowMs, resolveDate);
      expect(res).toEqual({ id: (raw as { id: string }).id, valid: false });
    }
  });

  it('accepts valid reports including 5-minute future slack and merges entries on the same date', () => {
    const res = validateOfflineReport(
      {
        id: 'Abc-123-XYZ',
        days: [
          { at: Date.parse('2026-06-15T01:00:00Z'), seconds: 40000 },
          { at: nowMs + 5 * 60_000, seconds: 46400 }, // exactly at +5m slack, merged total = 86400
          { at: nowMs - 15 * 86400_000, seconds: 600 } // exactly at -15d boundary
        ]
      },
      nowMs,
      resolveDate
    );
    expect(res).not.toBeNull();
    expect(res?.valid).toBe(true);
    if (res && res.valid) {
      expect(res.byDate.get('2026-06-15')).toBe(86400);
      expect(res.byDate.get('2026-05-31')).toBe(600);
    }
  });
});

describe('WebSocketHub & WatchtowerStore — offlinePolicy interval and offlineReport', () => {
  let tempDir: string;
  let store: WatchtowerStore;
  let hub: WebSocketHub;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-offline-test-'));
    store = new WatchtowerStore(tempDir);
    hub = new WebSocketHub(store);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const connect = (deviceId: string) => {
    const ws = new FakeSocket();
    hub.registerClient(deviceId, ws as unknown as WebSocket, 'windows');
    return ws;
  };

  const lastAck = (ws: FakeSocket) => {
    const acks = ws.sent.filter((m) => m.type === 'HEARTBEAT_ACK');
    return acks[acks.length - 1];
  };

  it('sends offlinePolicy on first ACK, at most every 30s, immediately on lock change, and skips computation otherwise', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.updateChildPolicy(child.id, { dailyGlobalLimitSeconds: 3600 });
    store.linkDeviceToChild('leo-pc', child.id);

    const spy = vi.spyOn(offlinePolicyMod, 'buildOfflinePolicy');
    const ws = connect('leo-pc');

    // 1. First ACK of connection sends offlinePolicy
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeDefined();
    expect(lastAck(ws).offlinePolicy.locked).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);

    // 2. Heartbeat 10s later: omitted AND buildOfflinePolicy not called
    vi.setSystemTime(new Date(Date.now() + 10_000));
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);

    // 3. Parent toggles emergency lock 5s later -> sent immediately!
    vi.setSystemTime(new Date(Date.now() + 5_000));
    store.setChildEmergencyLock(child.id, true);
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeDefined();
    expect(lastAck(ws).offlinePolicy.locked).toBe('EMERGENCY_LOCK');
    expect(spy).toHaveBeenCalledTimes(2);

    // 4. Another heartbeat 5s later with lock unchanged -> omitted, not computed
    vi.setSystemTime(new Date(Date.now() + 5_000));
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(2);

    // 5. Parent unlocks 5s later -> sent immediately!
    vi.setSystemTime(new Date(Date.now() + 5_000));
    store.setChildEmergencyLock(child.id, false);
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeDefined();
    expect(lastAck(ws).offlinePolicy.locked).toBeNull();
    expect(spy).toHaveBeenCalledTimes(3);

    // 6. Heartbeat at 29.999s after last send -> still omitted
    vi.setSystemTime(new Date(Date.now() + OFFLINE_POLICY_SEND_INTERVAL_MS - 1));
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(3);

    // 7. 1ms later (30s elapsed) -> sent!
    vi.setSystemTime(new Date(Date.now() + 1));
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws).offlinePolicy).toBeDefined();
    expect(spy).toHaveBeenCalledTimes(4);

    // 8. Reconnect -> first ACK on new connection sends immediately
    const ws2 = connect('leo-pc');
    ws2.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 5 });
    expect(lastAck(ws2).offlinePolicy).toBeDefined();
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it('accepts offlineReport for today and yesterday, updates enforcement & status in the same ACK, and creates no app/category/activity entries', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.updateChildPolicy(child.id, { dailyGlobalLimitSeconds: 3600 });
    store.linkDeviceToChild('leo-pc', child.id);

    const ws = connect('leo-pc');
    ws.receive({
      type: 'HEARTBEAT',
      currentApp: 'chrome.exe',
      isIdle: true,
      elapsedActiveDeltaSeconds: 0,
      offlineReport: {
        id: 'rep-001',
        days: [
          { at: Date.parse('2026-06-15T09:00:00Z'), seconds: 3600 }, // today: exhausts limit!
          { at: Date.parse('2026-06-14T15:00:00Z'), seconds: 1800 }  // yesterday
        ]
      }
    });

    const ack = lastAck(ws);
    expect(ack.offlineReportAccepted).toBe('rep-001');
    // Enforcement decision and status in this same ACK must already include the added time
    expect(ack.decision.shouldLogoffUser).toBe(true);
    expect(ack.decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');
    expect(ack.status.remainingSeconds).toBe(0);
    expect(ack.status.lockReason).toBe('GLOBAL_LIMIT_EXHAUSTED');
    expect(ack.offlinePolicy.days[0].remainingSeconds).toBe(0);

    // Device and child totals updated for today and yesterday
    const devToday = store.getDailyUsage('leo-pc', '2026-06-15');
    const devYesterday = store.getDailyUsage('leo-pc', '2026-06-14');
    const childToday = store.getChildDailyUsage(child.id, '2026-06-15');
    const childYesterday = store.getChildDailyUsage(child.id, '2026-06-14');

    expect(devToday.totalActiveSeconds).toBe(3600);
    expect(devYesterday.totalActiveSeconds).toBe(1800);
    expect(childToday.totalActiveSeconds).toBe(3600);
    expect(childYesterday.totalActiveSeconds).toBe(1800);

    // No app or category attribution
    expect(devToday.appSeconds).toEqual({});
    expect(childToday.appSeconds).toEqual({});
    expect(Object.values(devToday.categorySeconds).every((v) => v === 0)).toBe(true);
    expect(Object.values(childToday.categorySeconds).every((v) => v === 0)).toBe(true);

    // No activity log entries created
    expect(store.getTimeline('leo-pc', '2026-06-15')).toEqual([]);
    expect(store.getTimeline('leo-pc', '2026-06-14')).toEqual([]);
  });

  it('deduplicates repeated offlineReport ids per device including across store restarts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.linkDeviceToChild('leo-pc', child.id);
    store.linkDeviceToChild('leo-mac', child.id);

    const ws = connect('leo-pc');
    const report = {
      id: 'dup-id-1',
      days: [{ at: Date.parse('2026-06-15T10:00:00Z'), seconds: 600 }]
    };

    // First send
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', isIdle: true, elapsedActiveDeltaSeconds: 0, offlineReport: report });
    expect(lastAck(ws).offlineReportAccepted).toBe('dup-id-1');
    expect(store.getDailyUsage('leo-pc', '2026-06-15').totalActiveSeconds).toBe(600);
    expect(store.getChildDailyUsage(child.id, '2026-06-15').totalActiveSeconds).toBe(600);

    // Resend same id from same device -> echoed, not counted twice
    ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', isIdle: true, elapsedActiveDeltaSeconds: 0, offlineReport: report });
    expect(lastAck(ws).offlineReportAccepted).toBe('dup-id-1');
    expect(store.getDailyUsage('leo-pc', '2026-06-15').totalActiveSeconds).toBe(600);
    expect(store.getChildDailyUsage(child.id, '2026-06-15').totalActiveSeconds).toBe(600);

    // Restart store from disk and resend same id -> STILL not counted twice!
    store.close();
    store = new WatchtowerStore(tempDir);
    hub = new WebSocketHub(store);
    const wsAfterRestart = connect('leo-pc');
    wsAfterRestart.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', isIdle: true, elapsedActiveDeltaSeconds: 0, offlineReport: report });
    expect(lastAck(wsAfterRestart).offlineReportAccepted).toBe('dup-id-1');
    expect(store.getDailyUsage('leo-pc', '2026-06-15').totalActiveSeconds).toBe(600);
    expect(store.getChildDailyUsage(child.id, '2026-06-15').totalActiveSeconds).toBe(600);

    // Same id from a DIFFERENT device IS counted
    const wsMac = connect('leo-mac');
    wsMac.receive({ type: 'HEARTBEAT', currentApp: 'com.apple.Safari', isIdle: true, elapsedActiveDeltaSeconds: 0, offlineReport: report });
    expect(lastAck(wsMac).offlineReportAccepted).toBe('dup-id-1');
    expect(store.getDailyUsage('leo-mac', '2026-06-15').totalActiveSeconds).toBe(600);
    expect(store.getChildDailyUsage(child.id, '2026-06-15').totalActiveSeconds).toBe(1200);
  });

  it('ignores invalid offlineReport without breaking the heartbeat and echoes valid ids on invalid reports', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.linkDeviceToChild('leo-pc', child.id);
    const ws = connect('leo-pc');

    // Invalid body with valid id -> echoed, heartbeat still processed, 0 offline seconds added
    ws.receive({
      type: 'HEARTBEAT',
      currentApp: 'chrome.exe',
      isIdle: false,
      elapsedActiveDeltaSeconds: 10,
      offlineReport: { id: 'bad-body-1', days: [{ at: Date.parse('2026-06-15T10:00:00Z'), seconds: 999999 }] }
    });
    expect(lastAck(ws).offlineReportAccepted).toBe('bad-body-1');
    expect(store.getDailyUsage('leo-pc', '2026-06-15').totalActiveSeconds).toBe(10);

    // Invalid id -> not echoed, heartbeat still processed
    ws.receive({
      type: 'HEARTBEAT',
      currentApp: 'chrome.exe',
      isIdle: false,
      elapsedActiveDeltaSeconds: 10,
      offlineReport: { id: 'invalid id with spaces!', days: [{ at: Date.parse('2026-06-15T10:00:00Z'), seconds: 500 }] }
    });
    expect(lastAck(ws).offlineReportAccepted).toBeUndefined();
    expect(store.getDailyUsage('leo-pc', '2026-06-15').totalActiveSeconds).toBe(20);
  });

  it('migrates an old database missing devices.last_offline_report_id cleanly', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-old-db-'));
    try {
      // Create a SQLite database with the pre-offline-lock `devices` table (no last_offline_report_id column)
      const dbPath = path.join(oldDir, 'watchtower.db');
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE system_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE children (
          id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE devices (
          device_id TEXT PRIMARY KEY,
          child_id TEXT,
          manual_lock INTEGER NOT NULL DEFAULT 0,
          platform TEXT NOT NULL DEFAULT 'windows',
          app_display_names TEXT NOT NULL DEFAULT '{}',
          last_utc_offset_minutes INTEGER,
          updated_at TEXT NOT NULL
        );
        INSERT INTO system_settings (key, value, updated_at) VALUES ('children_migrated', '1', '2026-06-01T00:00:00Z');
        INSERT INTO devices (device_id, child_id, manual_lock, platform, app_display_names, last_utc_offset_minutes, updated_at)
        VALUES ('legacy-pc', NULL, 0, 'windows', '{}', 0, '2026-06-01T00:00:00Z');
      `);
      rawDb.close();

      // Open WatchtowerStore on the old DB -> migrates schema automatically
      const migratedStore = new WatchtowerStore(oldDir);
      expect(migratedStore.getDevice('legacy-pc')).toBeDefined();

      const r1 = migratedStore.recordHeartbeat({
        deviceId: 'legacy-pc',
        hostname: 'legacy-pc',
        currentApp: 'chrome.exe',
        windowTitle: 'Test',
        isIdle: true,
        idleSeconds: 60,
        elapsedActiveDeltaSeconds: 0,
        offlineReport: {
          id: 'migrated-rep-1',
          days: [{ at: Date.parse('2026-06-15T08:00:00Z'), seconds: 420 }]
        }
      });
      expect(r1.offlineReportAccepted).toBe('migrated-rep-1');
      expect(migratedStore.getDailyUsage('legacy-pc', '2026-06-15').totalActiveSeconds).toBe(420);
      migratedStore.close();

      // Reopen and verify deduplication persisted in the migrated column
      const reopened = new WatchtowerStore(oldDir);
      const r2 = reopened.recordHeartbeat({
        deviceId: 'legacy-pc',
        hostname: 'legacy-pc',
        currentApp: 'chrome.exe',
        windowTitle: 'Test',
        isIdle: true,
        idleSeconds: 60,
        elapsedActiveDeltaSeconds: 0,
        offlineReport: {
          id: 'migrated-rep-1',
          days: [{ at: Date.parse('2026-06-15T08:00:00Z'), seconds: 420 }]
        }
      });
      expect(r2.offlineReportAccepted).toBe('migrated-rep-1');
      expect(reopened.getDailyUsage('legacy-pc', '2026-06-15').totalActiveSeconds).toBe(420);
      reopened.close();
    } finally {
      fs.rmSync(oldDir, { recursive: true, force: true });
    }
  });
});

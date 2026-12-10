import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';

vi.mock('../notify/slack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notify/slack.js')>();
  return {
    ...actual,
    notifySlack: vi.fn(),
    slackEnabled: () => true
  };
});

import { notifySlack } from '../notify/slack.js';
import { WatchtowerStore } from '../ledger/store.js';
import { ClientHeartbeatPayload } from '../types.js';
import {
  isValidTimeZone,
  localDateForTimeZone,
  localTodayForTimeZone,
  offsetMinutesToTimeZone
} from '../ledger/timezone.js';

const slack = vi.mocked(notifySlack);

function hb(deviceId: string, over: Partial<ClientHeartbeatPayload> = {}): ClientHeartbeatPayload {
  return {
    deviceId,
    hostname: deviceId,
    currentApp: 'chrome.exe',
    windowTitle: 'Test',
    isIdle: false,
    idleSeconds: 0,
    elapsedActiveDeltaSeconds: 10,
    utcOffsetMinutes: 0,
    ...over
  };
}

describe('Child Entity — Acceptance Criteria', () => {
  let tempDir: string;
  let store: WatchtowerStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-child-test-'));
    store = new WatchtowerStore(tempDir);
    slack.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    try { store.close(); } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });

  describe('shared daily limit across linked devices', () => {
    it('draws from one daily limit across two linked devices and locks both when exhausted', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T10:00:00Z'));

      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, { dailyGlobalLimitSeconds: 60 });
      store.linkDeviceToChild('dev-a', child.id);
      store.linkDeviceToChild('dev-b', child.id);

      // Device A uses 35s
      const r1 = store.recordHeartbeat(hb('dev-a', { elapsedActiveDeltaSeconds: 35 }));
      expect(r1.decision.shouldLogoffUser).toBe(false);
      expect(r1.childUsage?.totalActiveSeconds).toBe(35);

      // Advance 60s (non-overlapping), Device B uses 25s -> child hits 60s total
      vi.setSystemTime(new Date('2026-10-10T10:01:00Z'));
      const r2 = store.recordHeartbeat(hb('dev-b', { elapsedActiveDeltaSeconds: 25 }));
      expect(r2.childUsage?.totalActiveSeconds).toBe(60);
      expect(r2.decision.shouldLogoffUser).toBe(true);
      expect(r2.decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');

      // Device A also locks on its next heartbeat (even though dev-a itself only used 35s)
      vi.setSystemTime(new Date('2026-10-10T10:01:05Z'));
      const r3 = store.recordHeartbeat(hb('dev-a', { elapsedActiveDeltaSeconds: 3 }));
      expect(r3.decision.shouldLogoffUser).toBe(true);
      expect(r3.decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');
    });
  });

  describe('overlapping use across linked devices', () => {
    it('counts simultaneous heartbeats on two devices once toward total, category, and app seconds', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T12:00:10Z'));

      const child = store.createChild({ name: 'Maya', timeZone: 'UTC' });
      store.linkDeviceToChild('dev-1', child.id);
      store.linkDeviceToChild('dev-2', child.id);

      // Both devices run chrome.exe during the exact same 10-second window [12:00:00, 12:00:10)
      store.recordHeartbeat(hb('dev-1', { currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 10 }));
      store.recordHeartbeat(hb('dev-2', { currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 10 }));

      // Each device keeps its own per-device usage...
      expect(store.getDailyUsage('dev-1', '2026-10-10').totalActiveSeconds).toBe(10);
      expect(store.getDailyUsage('dev-2', '2026-10-10').totalActiveSeconds).toBe(10);

      // ...while the child counts the overlapping 10s ONCE across total, category, and app!
      const childUsage = store.getChildDailyUsage(child.id, '2026-10-10');
      expect(childUsage.totalActiveSeconds).toBe(10);
      expect(childUsage.categorySeconds.Browsers).toBe(10);
      expect(childUsage.appSeconds['chrome.exe']).toBe(10);
    });

    it('merges staggered overlapping heartbeats by wall-clock interval without double counting', () => {
      vi.useFakeTimers();
      const child = store.createChild({ name: 'Maya', timeZone: 'UTC' });
      store.linkDeviceToChild('dev-1', child.id);
      store.linkDeviceToChild('dev-2', child.id);

      // t=10s: dev-1 covers [7s, 10s) -> +3s (total 3s)
      vi.setSystemTime(new Date('2026-10-10T12:00:10.000Z'));
      store.recordHeartbeat(hb('dev-1', { currentApp: 'RobloxPlayerBeta.exe', elapsedActiveDeltaSeconds: 3 }));

      // t=11s: dev-2 covers [8s, 11s) -> overlaps [8s, 10s), adds [10s, 11s) = +1s (total 4s)
      vi.setSystemTime(new Date('2026-10-10T12:00:11.000Z'));
      store.recordHeartbeat(hb('dev-2', { currentApp: 'Minecraft.exe', elapsedActiveDeltaSeconds: 3 }));

      // t=13s: dev-1 covers [10s, 13s) -> overlaps [10s, 11s), adds [11s, 13s) = +2s (total 6s)
      vi.setSystemTime(new Date('2026-10-10T12:00:13.000Z'));
      store.recordHeartbeat(hb('dev-1', { currentApp: 'RobloxPlayerBeta.exe', elapsedActiveDeltaSeconds: 3 }));

      // t=14s: dev-2 covers [11s, 14s) -> overlaps [11s, 13s), adds [13s, 14s) = +1s (total 7s)
      vi.setSystemTime(new Date('2026-10-10T12:00:14.000Z'));
      store.recordHeartbeat(hb('dev-2', { currentApp: 'Minecraft.exe', elapsedActiveDeltaSeconds: 3 }));

      // Union of [7s, 14s) = 7s total and 7s Games (both apps are Games), while each app got its own 6s
      const usage = store.getChildDailyUsage(child.id, '2026-10-10');
      expect(usage.totalActiveSeconds).toBe(7);
      expect(usage.categorySeconds.Games).toBe(7);
      expect(usage.appSeconds['robloxplayerbeta.exe']).toBe(6);
      expect(usage.appSeconds['minecraft.exe']).toBe(6);
    });

    it('merges total time across different categories simultaneously while tracking each category', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T12:00:10.000Z'));

      const child = store.createChild({ name: 'Maya', timeZone: 'UTC' });
      store.linkDeviceToChild('dev-1', child.id);
      store.linkDeviceToChild('dev-2', child.id);

      // dev-1 plays a Game and dev-2 uses a Browser during [12:00:00, 12:00:10)
      store.recordHeartbeat(hb('dev-1', { currentApp: 'RobloxPlayerBeta.exe', elapsedActiveDeltaSeconds: 10 }));
      store.recordHeartbeat(hb('dev-2', { currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 10 }));

      const usage = store.getChildDailyUsage(child.id, '2026-10-10');
      expect(usage.totalActiveSeconds).toBe(10); // counted once!
      expect(usage.categorySeconds.Games).toBe(10);
      expect(usage.categorySeconds.Browsers).toBe(10);
    });

    it('carries fractional sub-second remainders across staggered heartbeats without rounding drift', () => {
      vi.useFakeTimers();
      const child = store.createChild({ name: 'Maya', timeZone: 'UTC' });
      store.linkDeviceToChild('dev-1', child.id);
      store.linkDeviceToChild('dev-2', child.id);

      // dev-1: [7.0s, 10.0s) -> +3.0s
      vi.setSystemTime(new Date('2026-10-10T12:00:10.000Z'));
      store.recordHeartbeat(hb('dev-1', { elapsedActiveDeltaSeconds: 3 }));

      // dev-2: [8.5s, 11.5s) -> +1.5s (1s added, 500ms carried)
      vi.setSystemTime(new Date('2026-10-10T12:00:11.500Z'));
      store.recordHeartbeat(hb('dev-2', { elapsedActiveDeltaSeconds: 3 }));

      // dev-1: [10.0s, 13.0s) -> uncovered [11.5s, 13.0s) = +1.5s (+500ms carried = 2.0s added)
      vi.setSystemTime(new Date('2026-10-10T12:00:13.000Z'));
      store.recordHeartbeat(hb('dev-1', { elapsedActiveDeltaSeconds: 3 }));

      // Union [7.0s, 13.0s) = exact 6s!
      expect(store.getChildDailyUsage(child.id, '2026-10-10').totalActiveSeconds).toBe(6);
    });
  });

  describe('unlinked devices', () => {
    it('is never locked by limits or bedtime, still records per-device activity, and locks via manual lock', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T23:30:00Z')); // Late night

      // Even if a child exists with strict limits and bedtime, an unlinked device is unaffected.
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, {
        dailyGlobalLimitSeconds: 10,
        emergencyLock: true,
        bedtime: { enabled: true, startHour: 20, startMinute: 0, endHour: 8, endMinute: 0 }
      });

      const r1 = store.recordHeartbeat(hb('unlinked-pc', {
        currentApp: 'RobloxPlayerBeta.exe',
        elapsedActiveDeltaSeconds: 60
      }));
      expect(r1.child).toBeNull();
      expect(r1.decision.shouldLogoffUser).toBe(false);
      expect(r1.decision.shouldKillApp).toBe(false);
      expect(r1.decision.shouldWarn).toBe(false);
      expect(store.getDailyUsage('unlinked-pc', '2026-10-10').totalActiveSeconds).toBe(60);

      // Manual lock locks the unlinked device.
      store.setDeviceManualLock('unlinked-pc', true);
      const r2 = store.recordHeartbeat(hb('unlinked-pc', { elapsedActiveDeltaSeconds: 3 }));
      expect(r2.decision.shouldLogoffUser).toBe(true);
      expect(r2.decision.reason).toBe('MANUAL_LOCK');

      // Unlocking restores free use.
      store.setDeviceManualLock('unlinked-pc', false);
      const r3 = store.recordHeartbeat(hb('unlinked-pc', { elapsedActiveDeltaSeconds: 3 }));
      expect(r3.decision.shouldLogoffUser).toBe(false);
    });
  });

  describe('child emergency lock vs per-device manual lock', () => {
    it('child emergency lock locks all of its devices; device manual lock locks only that device', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.linkDeviceToChild('dev-a', child.id);
      store.linkDeviceToChild('dev-b', child.id);

      // Per-device manual lock on dev-a locks ONLY dev-a.
      store.setDeviceManualLock('dev-a', true);
      expect(store.recordHeartbeat(hb('dev-a')).decision.shouldLogoffUser).toBe(true);
      expect(store.recordHeartbeat(hb('dev-a')).decision.reason).toBe('MANUAL_LOCK');
      expect(store.recordHeartbeat(hb('dev-b')).decision.shouldLogoffUser).toBe(false);

      // Clear manual lock; enable child emergency lock -> locks BOTH dev-a and dev-b.
      store.setDeviceManualLock('dev-a', false);
      store.setChildEmergencyLock(child.id, true);
      expect(store.recordHeartbeat(hb('dev-a')).decision.shouldLogoffUser).toBe(true);
      expect(store.recordHeartbeat(hb('dev-a')).decision.reason).toBe('EMERGENCY_LOCK');
      expect(store.recordHeartbeat(hb('dev-b')).decision.shouldLogoffUser).toBe(true);
      expect(store.recordHeartbeat(hb('dev-b')).decision.reason).toBe('EMERGENCY_LOCK');
    });
  });

  describe('child time zone for day rollover and bedtime', () => {
    it('uses the child IANA time zone for day rollover and bedtime, ignoring device offset', () => {
      vi.useFakeTimers();
      // 2026-08-23T02:30:00Z is:
      // - 22:30 on 2026-08-22 in America/New_York (EDT, UTC-4) -> inside 22:00-07:00 bedtime!
      // - 10:30 on 2026-08-23 in Asia/Shanghai (UTC+8) -> daytime, NOT bedtime!
      vi.setSystemTime(new Date('2026-08-23T02:30:00Z'));

      const child = store.createChild({ name: 'Leo', timeZone: 'America/New_York' });
      store.updateChildPolicy(child.id, {
        dailyGlobalLimitSeconds: 3600,
        bedtime: { enabled: true, startHour: 22, startMinute: 0, endHour: 7, endMinute: 0 }
      });
      store.linkDeviceToChild('ny-pc', child.id);

      // Device reports a spoofed/different offset (+480), but child timeZone wins!
      const r1 = store.recordHeartbeat(hb('ny-pc', { utcOffsetMinutes: 480, elapsedActiveDeltaSeconds: 10 }));
      expect(r1.decision.shouldLogoffUser).toBe(true);
      expect(r1.decision.reason).toBe('BEDTIME_CURFEW');
      expect(r1.childUsage?.date).toBe('2026-08-22'); // Still Aug 22 in New York!

      // Advance to 2026-08-23T04:05:00Z = 00:05 on 2026-08-23 in America/New_York -> day rolled over!
      vi.setSystemTime(new Date('2026-08-23T04:05:00Z'));
      const r2 = store.recordHeartbeat(hb('ny-pc', { utcOffsetMinutes: 480, elapsedActiveDeltaSeconds: 10 }));
      expect(r2.childUsage?.date).toBe('2026-08-23');
      expect(r2.childUsage?.totalActiveSeconds).toBe(10); // fresh day total!

      // Switch child time zone to Asia/Shanghai -> at 04:05Z it is 12:05 local (daytime, not bedtime).
      store.updateChildMeta(child.id, { timeZone: 'Asia/Shanghai' });
      const r3 = store.recordHeartbeat(hb('ny-pc', { utcOffsetMinutes: -240, elapsedActiveDeltaSeconds: 10 }));
      expect(r3.decision.shouldLogoffUser).toBe(false);
    });

    it('inherits child time zone from its first device offset when not specified, and respects parent edits', () => {
      const child = store.createChild({ name: 'AutoTZ' });
      store.linkDeviceToChild('first-pc', child.id);
      store.recordHeartbeat(hb('first-pc', { utcOffsetMinutes: 480 }));
      expect(store.getChild(child.id)?.timeZone).toBe('UTC+08:00');

      // A second device with a different offset does NOT overwrite the time zone.
      store.linkDeviceToChild('second-pc', child.id);
      store.recordHeartbeat(hb('second-pc', { utcOffsetMinutes: -300 }));
      expect(store.getChild(child.id)?.timeZone).toBe('UTC+08:00');

      // Parent edits time zone explicitly.
      store.updateChildMeta(child.id, { timeZone: 'Europe/London' });
      expect(store.getChild(child.id)?.timeZone).toBe('Europe/London');

      // Utility sanity checks
      expect(offsetMinutesToTimeZone(0)).toBe('UTC');
      expect(offsetMinutesToTimeZone(330)).toBe('UTC+05:30');
      expect(offsetMinutesToTimeZone(-300)).toBe('UTC-05:00');
      expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
      expect(isValidTimeZone('UTC+08:00')).toBe(true);
      expect(isValidTimeZone('Not/A_Zone')).toBe(false);
      expect(localDateForTimeZone('UTC+08:00', Date.UTC(2026, 7, 23, 16, 30)).getUTCHours()).toBe(0);
      expect(localTodayForTimeZone('UTC+08:00', Date.UTC(2026, 7, 23, 16, 30))).toBe('2026-08-24');
    });
  });

  describe('moving a device', () => {
    it('leaves earlier usage with the old child and counts only subsequent usage toward the new child', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T10:00:00Z'));

      const alice = store.createChild({ name: 'Alice', timeZone: 'UTC' });
      const bob = store.createChild({ name: 'Bob', timeZone: 'UTC' });

      store.linkDeviceToChild('shared-laptop', alice.id);
      store.recordHeartbeat(hb('shared-laptop', { currentApp: 'RobloxPlayerBeta.exe', elapsedActiveDeltaSeconds: 45 }));

      expect(store.getChildDailyUsage(alice.id, '2026-10-10').totalActiveSeconds).toBe(45);
      expect(store.getChildDailyUsage(bob.id, '2026-10-10').totalActiveSeconds).toBe(0);

      // Move device from Alice to Bob
      store.linkDeviceToChild('shared-laptop', bob.id);
      expect(store.getDevice('shared-laptop')?.childId).toBe(bob.id);

      // Earlier usage stays with Alice; Bob starts at 0
      expect(store.getChildDailyUsage(alice.id, '2026-10-10').totalActiveSeconds).toBe(45);
      expect(store.getChildDailyUsage(bob.id, '2026-10-10').totalActiveSeconds).toBe(0);

      // New activity counts ONLY toward Bob
      vi.setSystemTime(new Date('2026-10-10T10:02:00Z'));
      store.recordHeartbeat(hb('shared-laptop', { currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 20 }));

      expect(store.getChildDailyUsage(alice.id, '2026-10-10').totalActiveSeconds).toBe(45);
      expect(store.getChildDailyUsage(bob.id, '2026-10-10').totalActiveSeconds).toBe(20);
      expect(store.getChildDailyUsage(bob.id, '2026-10-10').categorySeconds.Browsers).toBe(20);
    });
  });

  describe('deleting a child', () => {
    it('refuses deletion while the child still has linked devices, and succeeds once empty', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.linkDeviceToChild('leo-pc', child.id);

      const refused = store.deleteChild(child.id);
      expect(refused).toEqual({ deleted: false, error: 'HAS_DEVICES' });
      expect(store.getChild(child.id)).toBeDefined();

      // Unlink, then delete succeeds
      store.linkDeviceToChild('leo-pc', null);
      const ok = store.deleteChild(child.id);
      expect(ok).toEqual({ deleted: true });
      expect(store.getChild(child.id)).toBeUndefined();

      // Deleting again returns NOT_FOUND
      expect(store.deleteChild(child.id)).toEqual({ deleted: false, error: 'NOT_FOUND' });
    });
  });

  describe('tamper alerts name the child', () => {
    it('names both the device and the child on timezone-change and auto-update-disabled tamper alerts', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC+08:00' });
      store.linkDeviceToChild('leo-pc', child.id);

      store.recordHeartbeat(hb('leo-pc', { utcOffsetMinutes: 480, autoUpdate: true }));
      slack.mockClear();

      store.recordHeartbeat(hb('leo-pc', { utcOffsetMinutes: 0, autoUpdate: false }));
      const messages = slack.mock.calls.map(([text]) => text);
      expect(messages.some((m) => m.includes('leo-pc') && m.includes('Leo') && m.includes('timezone offset changed'))).toBe(true);
      expect(messages.some((m) => m.includes('leo-pc') && m.includes('Leo') && m.includes('auto-update is DISABLED'))).toBe(true);
    });
  });

  describe('migration from pre-child database', () => {
    it('creates one child named "Child", links all devices, picks most recently active policy & offset, seeds highest today usage, preserves history, and is idempotent', () => {
      vi.useFakeTimers();
      // Fixed instant: 2026-10-10T10:00:00Z -> in UTC+08:00 that is 2026-10-10 18:00
      vi.setSystemTime(new Date('2026-10-10T10:00:00Z'));

      const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-migrate-'));
      try {
        const dbPath = path.join(legacyDir, 'watchtower.db');
        const db = new DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE policies (device_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE daily_usage (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, date TEXT NOT NULL,
            total_active_seconds INTEGER NOT NULL DEFAULT 0, category_seconds TEXT NOT NULL,
            app_seconds TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE app_activity_logs (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, app TEXT NOT NULL,
            window_title TEXT NOT NULL, category TEXT NOT NULL, timestamp TEXT NOT NULL,
            date TEXT NOT NULL, hour INTEGER NOT NULL, duration_seconds INTEGER NOT NULL
          );
          CREATE TABLE telemetry_events (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, type TEXT NOT NULL,
            timestamp TEXT NOT NULL, data TEXT NOT NULL
          );
        `);

        const oldPolicy = {
          deviceId: 'old-pc',
          platform: 'windows',
          dailyGlobalLimitSeconds: 10800, // 3h
          warningThresholdSeconds: 300,
          emergencyLock: true, // per-device lock must carry over as manualLock on old-pc!
          bonusSecondsToday: 0,
          bedtime: { enabled: false, startHour: 21, startMinute: 0, endHour: 7, endMinute: 0 },
          categoryLimits: [],
          appRules: []
        };
        const activePolicy = {
          deviceId: 'active-mac',
          platform: 'macos',
          dailyGlobalLimitSeconds: 5400, // 1.5h (most recently active -> should win!)
          warningThresholdSeconds: 600,
          emergencyLock: false,
          bonusSecondsToday: 300,
          bonusDate: '2026-10-10',
          bedtime: { enabled: true, startHour: 21, startMinute: 30, endHour: 7, endMinute: 0 },
          categoryLimits: [{ category: 'Games', dailyLimitSeconds: 1800 }],
          appRules: [{ executableName: 'com.roblox.RobloxPlayer', displayName: 'Roblox', category: 'Games' }],
          appDisplayNames: { 'com.roblox.robloxplayer': 'Roblox' }
        };

        db.prepare('INSERT INTO policies (device_id, data, updated_at) VALUES (?, ?, ?);')
          .run('old-pc', JSON.stringify(oldPolicy), '2026-10-09T10:00:00Z');
        db.prepare('INSERT INTO policies (device_id, data, updated_at) VALUES (?, ?, ?);')
          .run('active-mac', JSON.stringify(activePolicy), '2026-10-10T09:00:00Z');

        // Activity logs: active-mac is more recent AND ran in UTC+08:00 (09:00Z -> local hour 17 on 2026-10-10)
        db.prepare(`
          INSERT INTO app_activity_logs (id, device_id, app, window_title, category, timestamp, date, hour, duration_seconds)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
        `).run('log-1', 'old-pc', 'chrome.exe', 'Search', 'Browsers', '2026-10-10T05:00:00Z', '2026-10-10', 13, 2400);

        db.prepare(`
          INSERT INTO app_activity_logs (id, device_id, app, window_title, category, timestamp, date, hour, duration_seconds)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
        `).run('log-2', 'active-mac', 'com.roblox.robloxplayer', 'Roblox', 'Games', '2026-10-10T09:00:00Z', '2026-10-10', 17, 900);

        // Today's usage: old-pc has HIGHER total (2400s) than active-mac (900s) -> migration-day usage should seed from old-pc!
        db.prepare(`
          INSERT INTO daily_usage (id, device_id, date, total_active_seconds, category_seconds, app_seconds, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).run(
          'old-pc_2026-10-10', 'old-pc', '2026-10-10', 2400,
          JSON.stringify({ Games: 600, Browsers: 1800, Social: 0, Media: 0, Education: 0, Productivity: 0, System: 0, Other: 0 }),
          JSON.stringify({ 'chrome.exe': 1800, 'minecraft.exe': 600 }),
          '2026-10-10T05:40:00Z'
        );
        db.prepare(`
          INSERT INTO daily_usage (id, device_id, date, total_active_seconds, category_seconds, app_seconds, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).run(
          'active-mac_2026-10-10', 'active-mac', '2026-10-10', 900,
          JSON.stringify({ Games: 900, Browsers: 0, Social: 0, Media: 0, Education: 0, Productivity: 0, System: 0, Other: 0 }),
          JSON.stringify({ 'com.roblox.robloxplayer': 900 }),
          '2026-10-10T09:15:00Z'
        );
        // Historical day usage (must be preserved!)
        db.prepare(`
          INSERT INTO daily_usage (id, device_id, date, total_active_seconds, category_seconds, app_seconds, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?);
        `).run(
          'old-pc_2026-10-08', 'old-pc', '2026-10-08', 3200,
          JSON.stringify({ Games: 3200, Browsers: 0, Social: 0, Media: 0, Education: 0, Productivity: 0, System: 0, Other: 0 }),
          JSON.stringify({ 'minecraft.exe': 3200 }),
          '2026-10-08T15:00:00Z'
        );
        db.close();

        // First startup runs migration
        const migrated = new WatchtowerStore(legacyDir);
        const children = migrated.getAllChildren();
        expect(children).toHaveLength(1);

        const child = children[0].child;
        expect(child.name).toBe('Child');
        expect(child.timeZone).toBe('UTC+08:00');
        // Policy from most recently active device (active-mac)
        expect(child.dailyGlobalLimitSeconds).toBe(5400);
        expect(child.warningThresholdSeconds).toBe(600);
        expect(child.bedtime.enabled).toBe(true);
        expect(child.bedtime.startHour).toBe(21);
        expect(child.bedtime.startMinute).toBe(30);
        expect(child.categoryLimits).toEqual([{ category: 'Games', dailyLimitSeconds: 1800 }]);
        expect(child.appRules).toHaveLength(1);

        // Both devices linked to "Child", preserving platform, display names, and per-device emergency locks as manualLock
        expect(child.emergencyLock).toBe(false); // copied from winning device (active-mac)
        expect(migrated.getDevice('old-pc')?.childId).toBe(child.id);
        expect(migrated.getDevice('old-pc')?.platform).toBe('windows');
        expect(migrated.getDevice('old-pc')?.manualLock).toBe(true); // carried over from old-pc's emergencyLock: true
        expect(migrated.getDevice('active-mac')?.childId).toBe(child.id);
        expect(migrated.getDevice('active-mac')?.platform).toBe('macos');
        expect(migrated.getDevice('active-mac')?.manualLock).toBe(false);
        expect(migrated.getDevice('active-mac')?.appDisplayNames).toEqual({ 'com.roblox.robloxplayer': 'Roblox' });

        // Migration-day child usage seeded from highest totalActiveSeconds device (old-pc: 2400s)
        const childUsage = migrated.getChildDailyUsage(child.id, '2026-10-10');
        expect(childUsage.totalActiveSeconds).toBe(2400);
        expect(childUsage.categorySeconds.Browsers).toBe(1800);
        expect(childUsage.categorySeconds.Games).toBe(600);
        expect(childUsage.appSeconds).toEqual({ 'chrome.exe': 1800, 'minecraft.exe': 600 });

        // Historical per-device usage is preserved intact
        expect(migrated.getDailyUsage('old-pc', '2026-10-08').totalActiveSeconds).toBe(3200);
        expect(migrated.getDailyUsage('active-mac', '2026-10-10').totalActiveSeconds).toBe(900);

        const snapshotChildId = child.id;
        migrated.close();

        // Reopening (running migration check again) changes nothing (idempotent)
        const reopened = new WatchtowerStore(legacyDir);
        const children2 = reopened.getAllChildren();
        expect(children2).toHaveLength(1);
        expect(children2[0].child.id).toBe(snapshotChildId);
        expect(children2[0].child.name).toBe('Child');
        expect(reopened.getChildDailyUsage(snapshotChildId, '2026-10-10').totalActiveSeconds).toBe(2400);
        expect(reopened.getDailyUsage('old-pc', '2026-10-08').totalActiveSeconds).toBe(3200);
        reopened.close();
      } finally {
        try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch {}
      }
    });

    it('does not create a default child on a fresh store, and keeps unlinked devices unlinked across restarts', () => {
      expect(store.getAllChildren()).toHaveLength(0);
      store.recordHeartbeat(hb('brand-new-pc'));
      expect(store.getDevice('brand-new-pc')?.childId).toBeNull();

      store.close();
      store = new WatchtowerStore(tempDir);
      expect(store.getAllChildren()).toHaveLength(0);
      expect(store.getDevice('brand-new-pc')?.childId).toBeNull();
    });

    it('skips malformed and non-object policy rows during migration without crashing', () => {
      const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-bad-migrate-'));
      try {
        const dbPath = path.join(badDir, 'watchtower.db');
        const db = new DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE policies (device_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE daily_usage (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, date TEXT NOT NULL,
            total_active_seconds INTEGER NOT NULL DEFAULT 0, category_seconds TEXT NOT NULL,
            app_seconds TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE app_activity_logs (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, app TEXT NOT NULL,
            window_title TEXT NOT NULL, category TEXT NOT NULL, timestamp TEXT NOT NULL,
            date TEXT NOT NULL, hour INTEGER NOT NULL, duration_seconds INTEGER NOT NULL
          );
          CREATE TABLE telemetry_events (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, type TEXT NOT NULL,
            timestamp TEXT NOT NULL, data TEXT NOT NULL
          );
        `);

        const insertPolicy = db.prepare('INSERT INTO policies (device_id, data, updated_at) VALUES (?, ?, ?);');
        insertPolicy.run('null-dev', 'null', '2026-10-10T10:00:00Z');
        insertPolicy.run('num-dev', '123', '2026-10-10T10:00:00Z');
        insertPolicy.run('arr-dev', '[1, 2, 3]', '2026-10-10T10:00:00Z');
        insertPolicy.run('str-dev', '"hello"', '2026-10-10T10:00:00Z');
        insertPolicy.run('bad-json-dev', '{not valid json', '2026-10-10T10:00:00Z');
        insertPolicy.run('good-pc', JSON.stringify({
          deviceId: 'good-pc',
          platform: 'windows',
          dailyGlobalLimitSeconds: 3600,
          warningThresholdSeconds: 300,
          emergencyLock: false,
          bonusSecondsToday: 0,
          bedtime: { enabled: false, startHour: 21, startMinute: 0, endHour: 7, endMinute: 0 },
          categoryLimits: [],
          appRules: []
        }), '2026-10-10T09:00:00Z');
        db.close();

        const migrated = new WatchtowerStore(badDir);
        const children = migrated.getAllChildren();
        expect(children).toHaveLength(1);
        expect(children[0].child.name).toBe('Child');
        expect(children[0].child.dailyGlobalLimitSeconds).toBe(3600);
        expect(migrated.getDevice('good-pc')?.childId).toBe(children[0].child.id);
        expect(migrated.hasDevice('null-dev')).toBe(false);
        expect(migrated.hasDevice('num-dev')).toBe(false);
        expect(migrated.hasDevice('arr-dev')).toBe(false);
        expect(migrated.hasDevice('bad-json-dev')).toBe(false);
        migrated.close();
      } finally {
        try { fs.rmSync(badDir, { recursive: true, force: true }); } catch {}
      }
    });
  });
});

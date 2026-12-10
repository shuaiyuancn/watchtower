import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { WatchtowerStore, MAX_APP_DISPLAY_NAMES } from '../ledger/store.js';
import { DEFAULT_APP_RULES } from '../ledger/rules.js';
import { ClientHeartbeatPayload } from '../types.js';

describe('Watchtower SQLite Store', () => {
  let tempDir: string;
  let store: WatchtowerStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-test-'));
    store = new WatchtowerStore(tempDir);
  });

  afterEach(() => {
    try {
      store.close();
    } catch {}
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('creates watchtower.db file in target directory', () => {
    const dbFile = path.join(tempDir, 'watchtower.db');
    expect(fs.existsSync(dbFile)).toBe(true);
  });

  it('creates and persists child with default policy across restarts', () => {
    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    expect(child.name).toBe('Leo');
    expect(child.timeZone).toBe('UTC');
    expect(child.dailyGlobalLimitSeconds).toBe(86400);
    expect(child.categoryLimits).toEqual([]);
    expect(child.bedtime?.enabled).toBe(false);

    store.close();

    // Reopen store from disk and verify persistence
    const newStore = new WatchtowerStore(tempDir);
    const persisted = newStore.getChild(child.id);
    expect(persisted?.name).toBe('Leo');
    expect(persisted?.dailyGlobalLimitSeconds).toBe(86400);
    expect(persisted?.categoryLimits).toEqual([]);
    expect(persisted?.bedtime?.enabled).toBe(false);
    newStore.close();
  });

  it('updates child policy and persists changes across instances', () => {
    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.updateChildPolicy(child.id, {
      dailyGlobalLimitSeconds: 3600,
      emergencyLock: true
    });
    store.close();

    const newStore = new WatchtowerStore(tempDir);
    const persisted = newStore.getChild(child.id);
    expect(persisted?.dailyGlobalLimitSeconds).toBe(3600);
    expect(persisted?.emergencyLock).toBe(true);
    newStore.close();
  });

  it('records heartbeats and accumulates active time in SQLite', () => {
    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.linkDeviceToChild('child-pc', child.id);

    const heartbeat: ClientHeartbeatPayload = {
      deviceId: 'child-pc',
      hostname: 'child-pc-host',
      currentApp: 'RobloxPlayerBeta.exe',
      windowTitle: 'Roblox',
      isIdle: false,
      idleSeconds: 0,
      elapsedActiveDeltaSeconds: 15
    };

    const result = store.recordHeartbeat(heartbeat);
    expect(result.usage.totalActiveSeconds).toBe(15);
    expect(result.usage.categorySeconds['Games']).toBe(15);
    expect(result.usage.appSeconds['robloxplayerbeta.exe']).toBe(15);
    expect(result.childUsage?.totalActiveSeconds).toBe(15);
    expect(result.childUsage?.categorySeconds['Games']).toBe(15);
    expect(result.childUsage?.appSeconds['robloxplayerbeta.exe']).toBe(15);

    // Verify session
    const session = store.getActiveSession('child-pc');
    expect(session?.currentApp).toBe('RobloxPlayerBeta.exe');
    expect(session?.category).toBe('Games');

    store.close();

    // Reopen store from disk
    const newStore = new WatchtowerStore(tempDir);
    const usage = newStore.getDailyUsage('child-pc');
    expect(usage.totalActiveSeconds).toBe(15);
    expect(usage.categorySeconds['Games']).toBe(15);
    const childUsage = newStore.getChildDailyUsage(child.id);
    expect(childUsage.totalActiveSeconds).toBe(15);
    expect(childUsage.categorySeconds['Games']).toBe(15);
    newStore.close();
  });

  it('records and queries telemetry events', () => {
    store.recordTelemetry({
      deviceId: 'child-pc',
      timestamp: new Date().toISOString(),
      type: 'YOUTUBE',
      app: 'chrome.exe',
      titleOrText: 'Math Tutorial - Khan Academy',
      details: { channel: 'Khan Academy' }
    });

    // Record telemetry for another machine
    store.recordTelemetry({
      deviceId: 'laptop-pc',
      timestamp: '2026-09-01T10:00:00.000Z',
      type: 'IM_MESSAGE',
      app: 'discord.exe',
      titleOrText: 'Hello from laptop',
      details: {}
    });

    // child-pc query should NOT include laptop-pc events
    const childLogs = store.getTelemetry('child-pc', 10);
    expect(childLogs.length).toBe(1);
    expect(childLogs[0].deviceId).toBe('child-pc');

    // laptop-pc query should only return its own event
    const laptopLogs = store.getTelemetry('laptop-pc', 10);
    expect(laptopLogs.length).toBe(1);
    expect(laptopLogs[0].deviceId).toBe('laptop-pc');
    expect(laptopLogs[0].type).toBe('IM_MESSAGE');

    // Date filtering test
    const pastDateLogs = store.getTelemetry('laptop-pc', 10, '2026-09-01');
    expect(pastDateLogs.length).toBe(1);
    const nonExistentDateLogs = store.getTelemetry('laptop-pc', 10, '2025-01-01');
    expect(nonExistentDateLogs.length).toBe(0);

    store.close();

    // Reopen store from disk
    const newStore = new WatchtowerStore(tempDir);
    const persistedLogs = newStore.getTelemetry('child-pc', 10);
    expect(persistedLogs.length).toBe(1);
    expect(persistedLogs[0].titleOrText).toBe('Math Tutorial - Khan Academy');
    expect(persistedLogs[0].deviceId).toBe('child-pc');
    newStore.close();
  });

  it('adjusts today-only bonus on a child (may go negative) without changing the base limit', () => {
    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    const daily = child.dailyGlobalLimitSeconds;
    store.adjustChildTime(child.id, 1800); // +30m today
    expect(store.getChild(child.id)?.bonusSecondsToday).toBe(1800);

    // Remove 60m: today's adjustment goes negative; base limit unchanged.
    store.adjustChildTime(child.id, -3600);
    expect(store.getChild(child.id)?.bonusSecondsToday).toBe(-1800);
    expect(store.getChild(child.id)?.dailyGlobalLimitSeconds).toBe(daily);

    store.setChildEmergencyLock(child.id, true);
    expect(store.getChild(child.id)?.emergencyLock).toBe(true);

    store.close();

    const newStore = new WatchtowerStore(tempDir);
    expect(newStore.getChild(child.id)?.bonusSecondsToday).toBe(-1800);
    expect(newStore.getChild(child.id)?.emergencyLock).toBe(true);
    newStore.close();
  });

  it('auto-migrates existing JSON database file to SQLite and links legacy devices to Child', () => {
    // Create legacy JSON file before initializing store
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-legacy-'));
    const jsonPath = path.join(legacyDir, 'watchtower_data.json');

    const legacyData = {
      policies: {
        'legacy-pc': {
          deviceId: 'legacy-pc',
          dailyGlobalLimitSeconds: 5400,
          warningThresholdSeconds: 300,
          emergencyLock: false,
          bonusSecondsToday: 600,
          bonusDate: new Date().toISOString().split('T')[0],
          bedtime: { enabled: true, startHour: 20, startMinute: 30, endHour: 7, endMinute: 0 },
          categoryLimits: [],
          appRules: []
        }
      },
      dailyUsage: {
        'legacy-pc_2026-08-23': {
          date: '2026-08-23',
          deviceId: 'legacy-pc',
          totalActiveSeconds: 1200,
          categorySeconds: { Games: 1200, Browsers: 0, Social: 0, Media: 0, Education: 0, Productivity: 0, System: 0, Other: 0 },
          appSeconds: { 'minecraft.exe': 1200 }
        }
      },
      telemetry: []
    };

    fs.writeFileSync(jsonPath, JSON.stringify(legacyData), 'utf-8');

    const migratedStore = new WatchtowerStore(legacyDir);
    const children = migratedStore.getAllChildren();
    expect(children).toHaveLength(1);
    expect(children[0].child.name).toBe('Child');
    expect(children[0].child.dailyGlobalLimitSeconds).toBe(5400);
    expect(children[0].child.bonusSecondsToday).toBe(600);
    expect(migratedStore.getDevice('legacy-pc')?.childId).toBe(children[0].child.id);

    const usage = migratedStore.getDailyUsage('legacy-pc', '2026-08-23');
    expect(usage.totalActiveSeconds).toBe(1200);

    // Verify backup file exists
    expect(fs.existsSync(`${jsonPath}.migrated`)).toBe(true);

    migratedStore.close();

    try {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    } catch {}
  });

  it('records timeline events and retrieves hourly breakdown', () => {
    const today = new Date().toISOString().split('T')[0];

    // Record heartbeats for Chrome and VS Code
    store.recordHeartbeat({
      deviceId: 'child-pc',
      hostname: 'child-pc-host',
      currentApp: 'chrome.exe',
      windowTitle: 'Google Search',
      isIdle: false,
      idleSeconds: 0,
      elapsedActiveDeltaSeconds: 30
    });

    store.recordHeartbeat({
      deviceId: 'child-pc',
      hostname: 'child-pc-host',
      currentApp: 'Code.exe',
      windowTitle: 'store.ts - watchtower',
      isIdle: false,
      idleSeconds: 0,
      elapsedActiveDeltaSeconds: 20
    });

    // 1. Test getTimeline
    const timeline = store.getTimeline('child-pc', today);
    expect(timeline.length).toBe(2);
    expect(timeline[0].app).toBe('code.exe');
    expect(timeline[0].windowTitle).toBe('store.ts - watchtower');
    expect(timeline[0].category).toBe('Productivity');
    expect(timeline[0].durationSeconds).toBe(20);

    expect(timeline[1].app).toBe('chrome.exe');
    expect(timeline[1].category).toBe('Browsers');
    expect(timeline[1].durationSeconds).toBe(30);

    // 2. Test getHourlyBreakdown
    const hourly = store.getHourlyBreakdown('child-pc', today);
    expect(hourly.length).toBe(24);
    // Heartbeats without an explicit offset are bucketed in UTC.
    const currentHour = new Date().getUTCHours();
    const currentBucket = hourly[currentHour];
    expect(currentBucket.totalSeconds).toBe(50);
    expect(currentBucket.categorySeconds['Browsers']).toBe(30);
    expect(currentBucket.categorySeconds['Productivity']).toBe(20);
    expect(currentBucket.appSeconds['chrome.exe']).toBe(30);
    expect(currentBucket.appSeconds['code.exe']).toBe(20);

    // 3. Test getDailyHistory
    const history = store.getDailyHistory('child-pc', 7);
    expect(history.length).toBeGreaterThanOrEqual(1);
    expect(history[0].totalActiveSeconds).toBe(50);

    // 4. Test getTimeline with hour filter
    const timelineThisHour = store.getTimeline('child-pc', today, 1000, currentHour);
    expect(timelineThisHour.length).toBe(2);

    const otherHour = (currentHour + 5) % 24;
    const timelineOtherHour = store.getTimeline('child-pc', today, 1000, otherHour);
    expect(timelineOtherHour.length).toBe(0);
  });

  it('groups continuing app heartbeats together in timeline rather than creating duplicate 3s rows', () => {
    const today = new Date().toISOString().split('T')[0];

    // Simulate 5 consecutive 3s heartbeats in zen.exe
    for (let i = 0; i < 5; i++) {
      store.recordHeartbeat({
        deviceId: 'grouped-pc',
        hostname: 'grouped-host',
        currentApp: 'zen.exe',
        windowTitle: `Tab ${i} - YouTube — Zen Browser`,
        isIdle: false,
        idleSeconds: 0,
        elapsedActiveDeltaSeconds: 3
      });
    }

    // Timeline should have only 1 merged entry with total duration 15s
    const timeline1 = store.getTimeline('grouped-pc', today);
    expect(timeline1.length).toBe(1);
    expect(timeline1[0].app).toBe('zen.exe');
    expect(timeline1[0].durationSeconds).toBe(15);
    expect(timeline1[0].category).toBe('Browsers');

    // Now switch to Code.exe for 3 consecutive 3s heartbeats
    for (let i = 0; i < 3; i++) {
      store.recordHeartbeat({
        deviceId: 'grouped-pc',
        hostname: 'grouped-host',
        currentApp: 'Code.exe',
        windowTitle: 'main.rs - watchtower',
        isIdle: false,
        idleSeconds: 0,
        elapsedActiveDeltaSeconds: 3
      });
    }

    const timeline2 = store.getTimeline('grouped-pc', today);
    expect(timeline2.length).toBe(2);
    // Newest is Code.exe (9s), previous is zen.exe (15s)
    expect(timeline2[0].app).toBe('code.exe');
    expect(timeline2[0].durationSeconds).toBe(9);
    expect(timeline2[1].app).toBe('zen.exe');
    expect(timeline2[1].durationSeconds).toBe(15);
  });

  it('deletes a device and all of its per-device stored data', () => {
    const today = new Date().toISOString().split('T')[0];
    store.recordHeartbeat({
      deviceId: 'gone-pc', hostname: 'gone-pc', currentApp: 'chrome.exe',
      windowTitle: 'x', isIdle: false, idleSeconds: 0, elapsedActiveDeltaSeconds: 10
    });
    expect(store.getAllDevices().some(d => d.deviceId === 'gone-pc')).toBe(true);
    expect(store.getTimeline('gone-pc', today).length).toBeGreaterThan(0);

    store.deleteDevice('gone-pc');

    expect(store.getAllDevices().some(d => d.deviceId === 'gone-pc')).toBe(false);
    expect(store.getTimeline('gone-pc', today).length).toBe(0);
    expect(store.getDailyHistory('gone-pc').length).toBe(0);

    // Stays gone after reopening the DB.
    const reopened = new WatchtowerStore(tempDir);
    expect(reopened.getAllDevices().some(d => d.deviceId === 'gone-pc')).toBe(false);
    reopened.close();
  });

  it('reassigns an app category on a child, persists the rule, and re-labels history/usage', () => {
    const today = new Date().toISOString().split('T')[0];
    const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
    store.linkDeviceToChild('cat-pc', child.id);

    // chrome.exe defaults to Browsers.
    for (let i = 0; i < 3; i++) {
      store.recordHeartbeat({
        deviceId: 'cat-pc',
        hostname: 'cat-pc',
        currentApp: 'chrome.exe',
        windowTitle: 'YouTube',
        isIdle: false,
        idleSeconds: 0,
        elapsedActiveDeltaSeconds: 10
      });
    }
    const before = store.getDailyUsage('cat-pc', today);
    expect(before.categorySeconds.Browsers).toBeGreaterThan(0);
    const chromeSecs = before.appSeconds['chrome.exe'];
    expect(chromeSecs).toBeGreaterThan(0);

    // Reassign to Games.
    const updatedChild = store.reassignChildAppCategory(child.id, 'chrome.exe', 'Games');
    expect(updatedChild.appRules.find(r => r.executableName.toLowerCase() === 'chrome.exe')?.category).toBe('Games');

    // Persisted rule now resolves chrome.exe to Games for future categorization.
    const reopened = new WatchtowerStore(tempDir);
    // Timeline rows are re-labelled.
    const timeline = reopened.getTimeline('cat-pc', today);
    expect(timeline.every(r => r.app !== 'chrome.exe' || r.category === 'Games')).toBe(true);
    // Category seconds moved from Browsers to Games on both child and device.
    const afterDevice = reopened.getDailyUsage('cat-pc', today);
    expect(afterDevice.categorySeconds.Games).toBeGreaterThanOrEqual(chromeSecs);
    expect(afterDevice.categorySeconds.Browsers || 0).toBe(0);
    const afterChild = reopened.getChildDailyUsage(child.id, today);
    expect(afterChild.categorySeconds.Games).toBeGreaterThanOrEqual(chromeSecs);
    expect(afterChild.categorySeconds.Browsers || 0).toBe(0);
    reopened.close();
  });

  it('validates app category names', () => {
    expect(WatchtowerStore.isValidCategory('Games')).toBe(true);
    expect(WatchtowerStore.isValidCategory('Nonsense')).toBe(false);
  });

  it('evaluates bedtime in the child time zone', () => {
    vi.useFakeTimers();
    try {
      // Fix the wall clock at 14:30 UTC.
      vi.setSystemTime(new Date('2026-08-23T14:30:00Z'));

      const child = store.createChild({ name: 'Leo', timeZone: 'UTC+08:00' });
      store.updateChildPolicy(child.id, {
        bedtime: { enabled: true, startHour: 22, startMinute: 0, endHour: 7, endMinute: 0 }
      });
      store.linkDeviceToChild('tz-pc', child.id);

      const base = {
        deviceId: 'tz-pc',
        hostname: 'tz-pc',
        currentApp: 'chrome.exe',
        windowTitle: '',
        isIdle: false,
        idleSeconds: 0,
        elapsedActiveDeltaSeconds: 3
      };

      // Child is in UTC+08:00 -> local time is 22:30 -> inside 22:00–07:00 curfew,
      // even if the device claims utcOffsetMinutes: 0!
      const inCurfew = store.recordHeartbeat({ ...base, utcOffsetMinutes: 0 });
      expect(inCurfew.decision.shouldLogoffUser).toBe(true);
      expect(inCurfew.decision.reason).toBe('BEDTIME_CURFEW');

      // Change child timeZone to UTC -> local time is 14:30 -> not curfew.
      store.updateChildMeta(child.id, { timeZone: 'UTC' });
      const notCurfew = store.recordHeartbeat({ ...base, utcOffsetMinutes: 480 });
      expect(notCurfew.decision.shouldLogoffUser).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets the child bonus at child-local midnight, not server midnight', () => {
    vi.useFakeTimers();
    try {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC+08:00' });
      store.linkDeviceToChild('bonus-pc', child.id);

      const base = {
        deviceId: 'bonus-pc',
        hostname: 'bonus-pc',
        currentApp: 'chrome.exe',
        windowTitle: '',
        isIdle: false,
        idleSeconds: 0,
        elapsedActiveDeltaSeconds: 3,
        utcOffsetMinutes: 480
      };

      // 10:00 local (02:00 UTC) on Aug 23: grant +3h.
      vi.setSystemTime(new Date('2026-08-23T02:00:00Z'));
      store.recordHeartbeat(base);
      store.adjustChildTime(child.id, 3 * 3600);
      expect(store.getChild(child.id)?.bonusSecondsToday).toBe(10800);

      // 23:59 local, same child day: bonus kept.
      vi.setSystemTime(new Date('2026-08-23T15:59:00Z'));
      const late = store.recordHeartbeat(base);
      expect(late.childChanged).toBe(false);
      expect(late.child?.bonusSecondsToday).toBe(10800);

      // 00:01 local Aug 24 (still Aug 23 in UTC): bonus resets.
      vi.setSystemTime(new Date('2026-08-23T16:01:00Z'));
      const nextDay = store.recordHeartbeat(base);
      expect(nextDay.childChanged).toBe(true);
      expect(nextDay.child?.bonusSecondsToday).toBe(0);

      // A grant on the new day starts from zero, and persists across restarts.
      store.adjustChildTime(child.id, 1800);
      expect(store.getChild(child.id)?.bonusSecondsToday).toBe(1800);
      store.close();
      store = new WatchtowerStore(tempDir);
      expect(store.getChild(child.id)?.bonusSecondsToday).toBe(1800);

      // Dashboard reads roll over a stale bonus at child-local midnight.
      vi.setSystemTime(new Date('2026-08-24T16:01:00Z'));
      expect(store.getChild(child.id)?.bonusSecondsToday).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('platform', () => {
    const hb = (deviceId: string, extra: Partial<ClientHeartbeatPayload> = {}): ClientHeartbeatPayload => ({
      deviceId,
      hostname: deviceId,
      currentApp: 'com.google.Chrome',
      windowTitle: '',
      isIdle: false,
      idleSeconds: 0,
      elapsedActiveDeltaSeconds: 3,
      utcOffsetMinutes: 0,
      ...extra
    });

    it('defaults a device that reports no platform to windows', () => {
      const { device } = store.ensureDevice('win-pc');
      expect(device.platform).toBe('windows');
    });

    it('records a new macOS device platform on reportPlatform and first heartbeat', () => {
      expect(store.reportPlatform('new-mac', 'macos')).toBe(true);
      expect(store.getDevice('new-mac')?.platform).toBe('macos');

      const result = store.recordHeartbeat(hb('hb-mac', { platform: 'macos' }));
      expect(result.device.platform).toBe('macos');
      expect(result.usage.categorySeconds['Browsers']).toBe(3);
      expect(result.usage.appSeconds['com.google.chrome']).toBe(3);
    });

    it('changes nothing when the platform is absent or unchanged', () => {
      const { device } = store.ensureDevice('steady-pc');
      expect(store.reportPlatform('steady-pc', undefined)).toBe(false);
      expect(store.reportPlatform('steady-pc', 'windows')).toBe(false);
      expect(store.getDevice('steady-pc')).toBe(device);
      expect(device.platform).toBe('windows');
      // An absent platform never creates a device either.
      expect(store.reportPlatform('ghost', undefined)).toBe(false);
      expect(store.getAllDevices().some((d) => d.deviceId === 'ghost')).toBe(false);
    });

    it('persists platform changes across restarts and preserves child rules', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.linkDeviceToChild('recat', child.id);
      store.reassignChildAppCategory(child.id, 'chrome.exe', 'Education');
      store.reportPlatform('recat', 'macos');

      const reopened = new WatchtowerStore(tempDir);
      expect(reopened.getDevice('recat')?.platform).toBe('macos');
      expect(reopened.getChild(child.id)?.appRules.find((r) => r.executableName === 'chrome.exe')?.category).toBe('Education');
      // The shared Windows defaults were not mutated by the reassignment.
      expect(DEFAULT_APP_RULES.find((r) => r.executableName === 'chrome.exe')?.category).toBe('Browsers');
      reopened.close();
    });

    it('reports a platform change from a heartbeat as a device change', () => {
      store.recordHeartbeat(hb('hb-switch', { currentApp: 'chrome.exe' }));
      const result = store.recordHeartbeat(hb('hb-switch', { platform: 'macos' }));
      expect(result.deviceChanged).toBe(true);
      expect(result.device.platform).toBe('macos');
      expect(store.recordHeartbeat(hb('hb-switch', { platform: 'macos' })).deviceChanged).toBe(false);
    });
  });

  describe('display names', () => {
    const hb = (deviceId: string, currentApp: string, appDisplayName?: string): ClientHeartbeatPayload => ({
      deviceId,
      hostname: deviceId,
      currentApp,
      appDisplayName,
      platform: 'macos',
      windowTitle: '',
      isIdle: false,
      idleSeconds: 0,
      elapsedActiveDeltaSeconds: 3,
      utcOffsetMinutes: 0
    });

    it('keeps the display name on the session and remembers it per device identifier', () => {
      const first = store.recordHeartbeat(hb('dn-mac', 'com.example.Game', 'Example Game'));
      expect(first.deviceChanged).toBe(true);
      expect(store.getActiveSession('dn-mac')?.appDisplayName).toBe('Example Game');
      expect(first.device.appDisplayNames).toEqual({ 'com.example.game': 'Example Game' });

      // Same label again: no device write.
      expect(store.recordHeartbeat(hb('dn-mac', 'com.example.Game', 'Example Game')).deviceChanged).toBe(false);

      // No label: the session drops it, the remembered label stays.
      store.recordHeartbeat(hb('dn-mac', 'com.example.Game'));
      expect(store.getActiveSession('dn-mac')?.appDisplayName).toBeUndefined();
      expect(store.getDevice('dn-mac')?.appDisplayNames?.['com.example.game']).toBe('Example Game');
    });

    it('never matches rules on the display name', () => {
      // "Google Chrome" is a display name, not an identifier: no Browsers match.
      const result = store.recordHeartbeat(hb('dn-rules', 'com.example.unknown', 'Google Chrome'));
      expect(store.getActiveSession('dn-rules')?.category).toBe('Other');
      expect(result.usage.appSeconds['com.example.unknown']).toBe(3);
    });

    it('caps remembered labels per device', () => {
      for (let i = 0; i < MAX_APP_DISPLAY_NAMES + 5; i++) {
        store.recordHeartbeat(hb('dn-cap', `com.example.app${i}`, `App ${i}`));
      }
      const names = store.getDevice('dn-cap')?.appDisplayNames || {};
      expect(Object.keys(names).length).toBe(MAX_APP_DISPLAY_NAMES);
      expect(names['com.example.app0']).toBeUndefined();
      expect(names[`com.example.app${MAX_APP_DISPLAY_NAMES + 4}`]).toBe(`App ${MAX_APP_DISPLAY_NAMES + 4}`);
    });

    it('labels a reassigned app with its remembered display name from a linked device', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.linkDeviceToChild('dn-recat', child.id);
      store.recordHeartbeat(hb('dn-recat', 'com.example.Game', 'Example Game'));
      const updated = store.reassignChildAppCategory(child.id, 'com.example.Game', 'Games');
      expect(updated.appRules.find((r) => r.executableName === 'com.example.Game')?.displayName).toBe('Example Game');
    });
  });
});

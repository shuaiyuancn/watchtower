import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import os from 'os';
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

import { notifySlack } from '../notify/slack.js';
import { getLatestBinaryHash, compareToLatest } from '../release/latest.js';
import { WatchtowerStore } from '../ledger/store.js';
import { WebSocketHub, LOCK_FAILED_ALERT_INTERVAL_MS } from '../ws/hub.js';
import { MAC_DEFAULT_APP_RULES } from '../ledger/rules.js';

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

const slack = vi.mocked(notifySlack);
const lockFailedAlerts = () => slack.mock.calls.filter(([text]) => text.includes('could not lock'));

describe('WebSocketHub', () => {
  let tempDir: string;
  let store: WatchtowerStore;
  let hub: WebSocketHub;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-hub-test-'));
    store = new WatchtowerStore(tempDir);
    hub = new WebSocketHub(store);
    slack.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const connect = (deviceId: string, platform?: 'windows' | 'macos') => {
    const ws = new FakeSocket();
    hub.registerClient(deviceId, ws as unknown as WebSocket, platform);
    return ws;
  };

  describe('LOCK_FAILED', () => {
    it('alerts Slack naming the device, at most once per device per interval', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-18T10:00:00Z'));
      const ws = connect('kid-mac', 'macos');

      ws.receive({ type: 'LOCK_FAILED', reason: 'screen still unlocked after pmset' });
      expect(lockFailedAlerts()).toHaveLength(1);
      expect(lockFailedAlerts()[0][0]).toContain('kid-mac');
      expect(lockFailedAlerts()[0][0]).toContain('screen still unlocked after pmset');

      // Repeats inside the window are swallowed.
      vi.setSystemTime(new Date(Date.now() + LOCK_FAILED_ALERT_INTERVAL_MS - 1000));
      ws.receive({ type: 'LOCK_FAILED' });
      expect(lockFailedAlerts()).toHaveLength(1);

      // A different device has its own window.
      const other = connect('other-mac', 'macos');
      other.receive({ type: 'LOCK_FAILED' });
      expect(lockFailedAlerts()).toHaveLength(2);

      // After the window, the device alerts again.
      vi.setSystemTime(new Date(Date.now() + 2000));
      ws.receive({ type: 'LOCK_FAILED' });
      expect(lockFailedAlerts()).toHaveLength(3);
    });

    it('survives a reconnect without re-alerting inside the window', () => {
      connect('flappy', 'macos').receive({ type: 'LOCK_FAILED' });
      connect('flappy', 'macos').receive({ type: 'LOCK_FAILED' });
      expect(lockFailedAlerts()).toHaveLength(1);
    });

    it('rejects a malformed message and strips Slack markup from the reason', () => {
      const ws = connect('kid-mac', 'macos');
      ws.receive({ type: 'LOCK_FAILED', reason: 'x'.repeat(300) });
      expect(lockFailedAlerts()).toHaveLength(0);

      ws.receive({ type: 'LOCK_FAILED', reason: '<!channel> *bold*\nsecond line' });
      expect(lockFailedAlerts()).toHaveLength(1);
      const text = lockFailedAlerts()[0][0];
      expect(text).not.toContain('<!channel>');
      expect(text).not.toContain('\n');
      expect(text).toContain('!channel bold second line');
    });
  });

  describe('platform', () => {
    it('seeds a Mac that connects with ?platform=macos before the first policy sync', () => {
      const ws = connect('new-mac', 'macos');
      const sync = ws.sent.find((m) => m.type === 'COMMAND' && m.command.action === 'SYNC_POLICY');
      expect(sync.command.policy.platform).toBe('macos');
      expect(sync.command.policy.appRules).toEqual(MAC_DEFAULT_APP_RULES);
    });

    it('leaves a Windows client that sends no platform as windows', () => {
      const ws = connect('win-pc');
      ws.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
      expect(store.getDevice('win-pc')?.platform).toBe('windows');
      expect(ws.sent.some((m) => m.type === 'HEARTBEAT_ACK')).toBe(true);
    });

    it('takes the platform and display name from a heartbeat, ignoring unknown platforms', () => {
      const ws = connect('hb-mac');
      ws.receive({ type: 'HEARTBEAT', currentApp: 'com.apple.Safari', platform: 'linux', elapsedActiveDeltaSeconds: 3 });
      expect(ws.sent.filter((m) => m.type === 'HEARTBEAT_ACK')).toHaveLength(1);
      expect(store.getDevice('hb-mac')?.platform).toBe('windows');

      ws.receive({
        type: 'HEARTBEAT',
        currentApp: 'com.apple.Safari',
        appDisplayName: 'Safari',
        platform: 'macos',
        elapsedActiveDeltaSeconds: 3
      });
      expect(store.getDevice('hb-mac')?.platform).toBe('macos');
      expect(store.getActiveSession('hb-mac')?.appDisplayName).toBe('Safari');
      expect(store.getActiveSession('hb-mac')?.category).toBe('Browsers');
    });

    it('rejects a heartbeat whose display name is over the cap', () => {
      const ws = connect('long-name');
      ws.receive({ type: 'HEARTBEAT', currentApp: 'com.apple.Safari', appDisplayName: 'x'.repeat(129) });
      expect(ws.sent.some((m) => m.type === 'HEARTBEAT_ACK')).toBe(false);
    });
  });

  describe('up-to-date check', () => {
    const connectedNotices = () => slack.mock.calls.filter(([text]) => text.includes('device connected'));

    it('compares a Mac with the macOS release asset and a PC with watchtower.exe', async () => {
      const latest = vi.mocked(getLatestBinaryHash);
      latest.mockClear();
      vi.mocked(compareToLatest).mockReturnValue(false);

      connect('kid-mac', 'macos').receive({ type: 'HEARTBEAT', currentApp: 'com.apple.Safari', binaryHash: 'a'.repeat(64) });
      connect('kid-pc').receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', binaryHash: 'b'.repeat(64) });
      await vi.waitFor(() => expect(connectedNotices()).toHaveLength(2));

      expect(latest.mock.calls).toEqual([['macos'], ['windows']]);
      const [mac, pc] = connectedNotices().map(([text]) => text);
      expect(mac).toContain('kid-mac');
      expect(mac).toContain('within ~30m');
      expect(pc).toContain('kid-pc');
      expect(pc).toContain('within ~30m');
      vi.mocked(compareToLatest).mockReturnValue(null);
    });
  });

  describe('child entity alerts and locking', () => {
    const newUnlinkedAlerts = () =>
      slack.mock.calls.filter(([text]) => text.includes('New unlinked device'));

    it('raises one alert on the first connection of a new unlinked device, and not on reconnect or restart', () => {
      connect('mystery-laptop');
      expect(newUnlinkedAlerts()).toHaveLength(1);
      expect(newUnlinkedAlerts()[0][0]).toContain('mystery-laptop');

      // Reconnecting the same device does not raise another alert.
      connect('mystery-laptop');
      expect(newUnlinkedAlerts()).toHaveLength(1);

      // Reopening the store and reconnecting does not raise another alert either.
      store.close();
      store = new WatchtowerStore(tempDir);
      hub = new WebSocketHub(store);
      connect('mystery-laptop');
      expect(newUnlinkedAlerts()).toHaveLength(1);
    });

    it('does not raise an unlinked alert when an already-linked device connects', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.linkDeviceToChild('known-pc', child.id);
      connect('known-pc');
      expect(newUnlinkedAlerts()).toHaveLength(0);
    });

    it('names the child in LOCK_FAILED alerts while keeping debounce per device', () => {
      const child = store.createChild({ name: 'Maya', timeZone: 'UTC' });
      store.linkDeviceToChild('maya-mac', child.id);
      const ws = connect('maya-mac', 'macos');

      ws.receive({ type: 'LOCK_FAILED', reason: 'still unlocked' });
      expect(lockFailedAlerts()).toHaveLength(1);
      expect(lockFailedAlerts()[0][0]).toContain('maya-mac');
      expect(lockFailedAlerts()[0][0]).toContain('Maya');
    });

    it('locks both linked devices and sends one per-child Slack alert when shared limit runs out', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-18T12:00:00Z'));

      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, { dailyGlobalLimitSeconds: 60 });
      store.linkDeviceToChild('leo-pc', child.id);
      store.linkDeviceToChild('leo-mac', child.id);

      const pcWs = connect('leo-pc', 'windows');
      const macWs = connect('leo-mac', 'macos');
      slack.mockClear();

      // PC uses 30s
      pcWs.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 30 });
      expect(pcWs.sent.at(-1).decision.shouldLogoffUser).toBe(false);

      // Advance 40s (non-overlapping) and Mac uses 30s -> child hits 60s limit
      vi.setSystemTime(new Date('2026-11-18T12:00:40Z'));
      macWs.receive({ type: 'HEARTBEAT', currentApp: 'com.apple.Safari', elapsedActiveDeltaSeconds: 30 });
      expect(macWs.sent.at(-1).decision.shouldLogoffUser).toBe(true);
      expect(macWs.sent.at(-1).decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');

      // Sibling PC immediately receives a LOCK_NOW command
      expect(pcWs.sent.some((m) => m.type === 'COMMAND' && m.command.action === 'LOCK_NOW')).toBe(true);

      // PC's next heartbeat also returns GLOBAL_LIMIT_EXHAUSTED
      vi.setSystemTime(new Date('2026-11-18T12:00:43Z'));
      pcWs.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
      expect(pcWs.sent.at(-1).decision.shouldLogoffUser).toBe(true);

      // Only ONE daily-limit-reached Slack alert went out, naming the child (not two per-device alerts)
      const limitAlerts = slack.mock.calls.filter(([text]) => text.includes('daily limit reached'));
      expect(limitAlerts).toHaveLength(1);
      expect(limitAlerts[0][0]).toContain('Leo');
    });

    it('does not flap kill alerts when two devices of one child alternate between a blocked app and idle', () => {
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, {
        appRules: [{ executableName: 'BlockedGame.exe', displayName: 'Blocked Game', category: 'Games', isBlockedAlways: true }]
      });
      store.linkDeviceToChild('dev-a', child.id);
      store.linkDeviceToChild('dev-b', child.id);

      const wsA = connect('dev-a', 'windows');
      const wsB = connect('dev-b', 'windows');
      slack.mockClear();

      // Alternating heartbeats: dev-a on blocked app, dev-b idle on desktop
      for (let i = 0; i < 4; i++) {
        wsA.receive({ type: 'HEARTBEAT', currentApp: 'BlockedGame.exe', isIdle: false, elapsedActiveDeltaSeconds: 3 });
        wsB.receive({ type: 'HEARTBEAT', currentApp: 'explorer.exe', isIdle: true, elapsedActiveDeltaSeconds: 0 });
      }

      const killAlerts = slack.mock.calls.filter(([text]) => text.includes('terminating'));
      expect(killAlerts).toHaveLength(1);
      expect(killAlerts[0][0]).toContain('Leo');
      expect(killAlerts[0][0]).toContain('dev-a');
    });

    it('does not reset child lock state when a manually-locked sibling sends heartbeats while child is at global limit', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-18T12:00:00Z'));

      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, { dailyGlobalLimitSeconds: 30 });
      store.linkDeviceToChild('dev-a', child.id);
      store.linkDeviceToChild('dev-b', child.id);
      store.setDeviceManualLock('dev-a', true);

      const wsA = connect('dev-a', 'windows');
      const wsB = connect('dev-b', 'windows');
      slack.mockClear();
      wsA.sent = [];
      wsB.sent = [];

      // dev-b exhausts the child's 30s global limit
      wsB.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 30 });
      expect(wsB.sent.at(-1).decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');

      // Alternating heartbeats from manually-locked dev-a and limit-exhausted dev-b
      for (let i = 1; i <= 3; i++) {
        vi.setSystemTime(new Date(`2026-11-18T12:00:0${i * 3}Z`));
        wsA.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
        expect(wsA.sent.at(-1).decision.reason).toBe('MANUAL_LOCK');
        wsB.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
        expect(wsB.sent.at(-1).decision.reason).toBe('GLOBAL_LIMIT_EXHAUSTED');
      }

      // Only ONE child daily-limit alert went out, and LOCK_NOW went to sibling dev-a only ONCE
      const limitAlerts = slack.mock.calls.filter(([text]) => text.includes('daily limit reached'));
      expect(limitAlerts).toHaveLength(1);
      const lockNowToA = wsA.sent.filter((m) => m.type === 'COMMAND' && m.command.action === 'LOCK_NOW');
      expect(lockNowToA).toHaveLength(1);
    });

    it('escapes <, > and & in child names before sending Slack alerts', () => {
      const child = store.createChild({ name: 'Leo & <!channel>', timeZone: 'UTC' });
      store.linkDeviceToChild('esc-mac', child.id);
      const ws = connect('esc-mac', 'macos');
      slack.mockClear();

      ws.receive({ type: 'LOCK_FAILED', reason: 'still unlocked' });
      expect(lockFailedAlerts()).toHaveLength(1);
      const text = lockFailedAlerts()[0][0];
      expect(text).toContain('Leo &amp; &lt;!channel&gt;');
      expect(text).not.toContain('<!channel>');
    });
  });

  describe('HEARTBEAT_ACK status', () => {
    it('includes computed screen time status for linked and unlinked devices', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-24T15:00:00Z')); // Monday 15:00 UTC

      // Unlinked device
      const unlinkedWs = connect('unlinked-pc', 'windows');
      unlinkedWs.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
      const unlinkedAck = unlinkedWs.sent.find((m) => m.type === 'HEARTBEAT_ACK');
      expect(unlinkedAck.status).toEqual({
        linked: false,
        lockReason: null,
        limitSeconds: null,
        remainingSeconds: null,
        curfew: null,
        categories: []
      });

      // Manually locked unlinked device keeps lockReason
      store.setDeviceManualLock('unlinked-pc', true);
      unlinkedWs.sent = [];
      unlinkedWs.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 3 });
      const lockedUnlinkedAck = unlinkedWs.sent.find((m) => m.type === 'HEARTBEAT_ACK');
      expect(lockedUnlinkedAck.status.linked).toBe(false);
      expect(lockedUnlinkedAck.status.lockReason).toBe('MANUAL_LOCK');

      // Linked device with limit, curfew, and category limit
      const child = store.createChild({ name: 'Leo', timeZone: 'UTC' });
      store.updateChildPolicy(child.id, {
        dailyGlobalLimitSeconds: 7200,
        bedtime: { enabled: true, startHour: 21, startMinute: 0, endHour: 7, endMinute: 0 },
        categoryLimits: [{ category: 'Games', dailyLimitSeconds: 3600, weekendOnly: true }]
      });
      store.linkDeviceToChild('leo-pc', child.id);

      const linkedWs = connect('leo-pc', 'windows');
      linkedWs.receive({ type: 'HEARTBEAT', currentApp: 'chrome.exe', elapsedActiveDeltaSeconds: 30 });
      const linkedAck = linkedWs.sent.find((m) => m.type === 'HEARTBEAT_ACK');
      expect(linkedAck.status).toEqual({
        linked: true,
        lockReason: null,
        limitSeconds: 7200,
        remainingSeconds: 7170,
        curfew: { start: '21:00', end: '07:00', active: false, startsInDays: 0 },
        categories: [
          { category: 'Games', limitSeconds: 3600, remainingSeconds: 3600, weekendOnly: true, blockedToday: true }
        ]
      });
    });
  });
});

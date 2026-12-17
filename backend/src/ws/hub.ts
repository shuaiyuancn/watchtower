import { WebSocket } from 'ws';
import { z } from 'zod';
import { WatchtowerStore } from '../ledger/store.js';
import { escapeSlackText, notifySlack } from '../notify/slack.js';
import { getLatestBinaryHash, compareToLatest } from '../release/latest.js';
import {
  Child,
  ClientHeartbeatPayload,
  DeviceRecord,
  EnforcementDecision,
  OfflineLockReason,
  OfflinePolicy,
  ServerCommand,
  Platform
} from '../types.js';
import { parsePlatform } from '../ledger/rules.js';
import { buildOfflinePolicy, getOfflineLockReason } from '../ledger/offline-policy.js';

// Bound every field a client can send so a malicious or buggy client cannot
// exhaust storage or memory (M2).
const STR = (max: number) => z.string().max(max);

const HeartbeatSchema = z.object({
  type: z.literal('HEARTBEAT'),
  hostname: STR(128).optional(),
  currentApp: STR(260).optional(),
  windowTitle: STR(512).optional(),
  isIdle: z.boolean().optional(),
  idleSeconds: z.number().finite().min(0).max(86400).optional(),
  elapsedActiveDeltaSeconds: z.number().finite().min(0).max(86400).optional(),
  utcOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  autoUpdate: z.boolean().optional(),
  version: STR(32).optional(),
  binaryHash: STR(64).optional(),
  // 'windows' | 'macos'. Any other value is ignored (treated as absent) by
  // parsePlatform rather than rejecting the whole heartbeat.
  platform: z.unknown().optional(),
  // Display name of currentApp (macOS clients). Shown to the parent only.
  appDisplayName: STR(128).optional(),
  // Optional offline screen-time report; validated as hostile input by the store
  // rather than rejecting the whole heartbeat.
  offlineReport: z.unknown().optional()
}).passthrough();

// Sent by a client that tried to lock the screen and found it did not lock
// (the macOS client verifies every lock).
const LockFailedSchema = z.object({
  type: z.literal('LOCK_FAILED'),
  reason: STR(256).optional()
}).passthrough();

// At most one lock-failure Slack alert per device in this window.
export const LOCK_FAILED_ALERT_INTERVAL_MS = 10 * 60 * 1000;

// Send offlinePolicy on the first ACK of each connection, immediately when
// `locked` changes, and otherwise at most once per this interval.
export const OFFLINE_POLICY_SEND_INTERVAL_MS = 30_000;

// Client text going into a Slack message: one line, no mrkdwn or <!channel>
// style mentions.
function sanitizeForSlack(s: string): string {
  return s.replace(/[\r\n\t]+/g, ' ').replace(/[<>&*_~`|]/g, '').trim().slice(0, 200);
}

const TelemetrySchema = z.object({
  type: z.literal('TELEMETRY'),
  telemetryType: z.enum(['YOUTUBE', 'IM_MESSAGE']).optional(),
  app: STR(128).optional(),
  titleOrText: STR(1024).optional(),
  details: z.record(z.any()).optional()
}).passthrough();

// Per-connection message rate limit.
const MAX_MSGS_PER_WINDOW = 60;
const RATE_WINDOW_MS = 10_000;

interface DeviceEnforcementState {
  warn: boolean;
  kill: boolean;
  manualLock: boolean;
}

interface ClientConnectionState {
  announced: boolean;
  lastOfflinePolicySentAt: number | null;
  lastOfflineLock: OfflineLockReason | null;
}

export class WebSocketHub {
  private store: WatchtowerStore;
  private clientSockets: Map<string, WebSocket> = new Map(); // deviceId -> socket
  private dashboardSockets: Set<WebSocket> = new Set(); // connected web dashboards
  // Child-wide lock dedup (global limit, bedtime, child emergency lock) so
  // alerts and sibling LOCK_NOW commands go out once per child on the rising edge.
  private childLockActive: Map<string, boolean> = new Map();
  // Per-device alert state for app/category kills, warnings, and manual lock,
  // since foreground app decisions are per device.
  private deviceEnfState: Map<string, DeviceEnforcementState> = new Map();
  // When each device last raised a LOCK_FAILED Slack alert (debounce).
  private lockFailedAlertAt: Map<string, number> = new Map();

  constructor(store: WatchtowerStore) {
    this.store = store;
  }

  // `platform` comes from the connect URL (?platform=macos), already validated;
  // undefined for Windows clients, which send none.
  public registerClient(deviceId: string, ws: WebSocket, platform?: Platform): void {
    this.clientSockets.set(deviceId, ws);
    console.log(`[WS Hub] Device client connected: ${deviceId}${platform ? ` (${platform})` : ''}`);

    const isNewDevice = !this.store.hasDevice(deviceId);
    const { device } = this.store.ensureDevice(deviceId, platform);
    const platformChanged = this.store.reportPlatform(deviceId, platform);

    // First connection of an unknown, unlinked device raises one alert so a
    // device whose ID changed cannot quietly slip outside its child's limits.
    if (isNewDevice && !device.childId) {
      notifySlack(`🆕 New unlinked device: *${deviceId}* connected for the first time — no limits apply until linked to a child in the dashboard.`);
    }

    // The "device connected" Slack notice is deferred to the first heartbeat so
    // it can include the client's version and whether it is up to date.
    const conn: ClientConnectionState = {
      announced: false,
      lastOfflinePolicySentAt: null,
      lastOfflineLock: null
    };

    // Send initial policy sync immediately upon connection (same wire protocol)
    const wirePolicy = this.store.getEffectiveWirePolicy(deviceId);
    this.sendCommandToClient(deviceId, {
      action: 'SYNC_POLICY',
      policy: wirePolicy
    });

    this.broadcastToDashboards({
      type: 'DEVICE_CONNECTED',
      deviceId,
      device: this.store.getDeviceSummary(deviceId)
    });
    if (isNewDevice || platformChanged) {
      this.broadcastToDashboards({
        type: 'DEVICE_UPDATED',
        device: this.store.getDeviceSummary(deviceId)
      });
    }

    let msgCount = 0;
    let windowStart = Date.now();

    ws.on('message', (raw) => {
      // Per-connection flood protection (M2).
      const now = Date.now();
      if (now - windowStart > RATE_WINDOW_MS) {
        windowStart = now;
        msgCount = 0;
      }
      if (++msgCount > MAX_MSGS_PER_WINDOW) {
        return; // silently drop; client is exceeding the allowed rate
      }

      // Cap raw frame size before parsing (guards against oversized payloads).
      const text = raw.toString();
      if (text.length > 8192) {
        console.warn(`[WS Hub] Oversized message from ${deviceId} dropped (${text.length} bytes)`);
        return;
      }

      try {
        const msg = JSON.parse(text);
        this.handleClientMessage(deviceId, msg, ws, conn);
      } catch (err) {
        console.error(`[WS Hub] Invalid message from ${deviceId}:`, err);
      }
    });

    ws.on('close', () => {
      console.log(`[WS Hub] Device client disconnected: ${deviceId}`);
      // Only clear if this socket is still the registered one (avoid races with
      // a reconnect that already replaced it).
      if (this.clientSockets.get(deviceId) === ws) {
        this.clientSockets.delete(deviceId);
        this.deviceEnfState.delete(deviceId);

        const dev = this.store.getDevice(deviceId);
        const child = dev?.childId ? this.store.getChild(dev.childId) : undefined;
        if (child) {
          // Only reset child lock edge-state when none of the child's
          // devices remain connected.
          const anySiblingConnected = this.store
            .getDevicesForChild(child.id)
            .some((d) => this.clientSockets.has(d.deviceId));
          if (!anySiblingConnected) {
            this.childLockActive.delete(child.id);
          }
        }
        const ownerTag = child ? ` (${escapeSlackText(child.name)})` : '';
        notifySlack(`🔴 Watchtower device disconnected: *${deviceId}*${ownerTag}`);
      }

      const session = this.store.getActiveSession(deviceId);
      if (session) {
        session.connected = false;
      }

      this.broadcastToDashboards({
        type: 'DEVICE_DISCONNECTED',
        deviceId,
        timestamp: new Date().toISOString()
      });
    });
  }

  public registerDashboard(ws: WebSocket): void {
    this.dashboardSockets.add(ws);
    console.log(`[WS Hub] Parent dashboard connected. Total dashboards: ${this.dashboardSockets.size}`);

    // Send full system snapshot to newly connected dashboard
    ws.send(JSON.stringify({
      type: 'INIT_STATE',
      children: this.store.getAllChildren(),
      devices: this.store.getAllDevices(),
      recentTelemetry: this.store.getTelemetry(undefined, 20)
    }));

    ws.on('close', () => {
      this.dashboardSockets.delete(ws);
    });
  }

  private logEnforcementTransitions(
    deviceId: string,
    child: Child | null,
    decision: EnforcementDecision,
    currentApp: string
  ): void {
    const safeChildName = child ? escapeSlackText(child.name) : '';
    const ownerTag = child ? ` (${safeChildName})` : ' (unlinked)';

    // Per-device alert state: manual lock, app/category kill, and warnings.
    // Foreground app decisions differ per device, so tracking these per device
    // prevents alternating heartbeats from two devices from flapping alerts.
    const prevDev = this.deviceEnfState.get(deviceId) || { warn: false, kill: false, manualLock: false };
    const isManualLock = decision.shouldLogoffUser && decision.reason === 'MANUAL_LOCK';
    const isKill = decision.shouldKillApp;
    const isWarnOnly = decision.shouldWarn && !decision.shouldLogoffUser && !decision.shouldKillApp;

    if (isManualLock && !prevDev.manualLock) {
      notifySlack(`🔒 *${deviceId}*${ownerTag}: activity while manually locked — locking screen.`);
    }
    if (isKill && !prevDev.kill && child) {
      notifySlack(`🛑 *${safeChildName}*: app limit reached — terminating *${currentApp || 'app'}* on *${deviceId}*.${decision.reason ? ` (${decision.reason})` : ''}`);
    }
    if (isWarnOnly && !prevDev.warn && child) {
      notifySlack(`⏳ *${safeChildName}*: ${decision.warningMessage || '5-minute warning — time almost up.'}`);
    }

    this.deviceEnfState.set(deviceId, {
      warn: isWarnOnly,
      kill: isKill,
      manualLock: isManualLock
    });

    // Child-wide lock dedup: global limit, bedtime, and child emergency lock.
    // A per-device MANUAL_LOCK decision must NOT reset the child-wide lock state.
    if (!child || isManualLock) return;

    const prevChildLock = this.childLockActive.get(child.id) ?? false;
    const isChildLock =
      decision.shouldLogoffUser &&
      (decision.reason === 'GLOBAL_LIMIT_EXHAUSTED' ||
        decision.reason === 'BEDTIME_CURFEW' ||
        decision.reason === 'EMERGENCY_LOCK');

    if (isChildLock && !prevChildLock) {
      if (decision.reason === 'BEDTIME_CURFEW') {
        notifySlack(`🌙 *${safeChildName}*: **in use during curfew** — locking devices.${currentApp ? ` (app: ${currentApp})` : ''}`);
      } else if (decision.reason === 'EMERGENCY_LOCK') {
        notifySlack(`🔒 *${safeChildName}*: activity while emergency-locked — locking devices.`);
      } else {
        notifySlack(`⛔ *${safeChildName}*: daily limit reached — locking devices.${decision.reason ? ` (${decision.reason})` : ''}`);
      }

      // Immediately lock every other connected device linked to this child as well.
      this.sendCommandToChildDevices(
        child.id,
        {
          action: 'LOCK_NOW',
          message: decision.warningMessage || 'Screen time limit reached.'
        },
        (d) => d.deviceId !== deviceId
      );
    }

    this.childLockActive.set(child.id, isChildLock);
  }

  // Resolve whether the just-connected device runs the latest release, then
  // record it on the session and announce the connection (version + up-to-date
  // hint) to Slack and the dashboards. Best-effort; never throws.
  private async announceClientConnect(
    deviceId: string,
    clientVersion: string | undefined,
    binaryHash: string | undefined
  ): Promise<void> {
    // Compare against the release asset of the device's own platform: a Mac
    // runs watchtower-macos-arm64, not watchtower.exe.
    let platform: Platform = 'windows';
    try {
      platform = this.store.getDevice(deviceId)?.platform ?? 'windows';
    } catch {
      platform = 'windows';
    }

    let isLatest: boolean | null = null;
    try {
      const latest = await getLatestBinaryHash(platform);
      isLatest = compareToLatest(latest, binaryHash);
    } catch {
      isLatest = null;
    }

    this.store.markDeviceVersionStatus(deviceId, clientVersion, binaryHash, isLatest);

    const child = this.store.getChildForDevice(deviceId);
    const ownerTag = child ? ` (${escapeSlackText(child.name)})` : '';
    const versionLabel = clientVersion ? `v${clientVersion}` : 'unknown version';
    // Windows clients and the macOS helper both check every 30 minutes.
    const updateWindow = '~30m';
    const hint =
      isLatest === true
        ? '✅ up to date'
        : isLatest === false
          ? `⚠️ outdated — will auto-update within ${updateWindow}`
          : 'ℹ️ version status unknown';
    notifySlack(`🟢 Watchtower device connected: *${deviceId}*${ownerTag} — ${versionLabel} (${hint})`);

    this.broadcastToDashboards({
      type: 'DEVICE_VERSION',
      deviceId,
      clientVersion: clientVersion ?? null,
      isLatest
    });
  }

  private handleClientMessage(deviceId: string, msg: any, ws: WebSocket, conn?: ClientConnectionState): void {
    if (msg?.type === 'HEARTBEAT') {
      const parsed = HeartbeatSchema.safeParse(msg);
      if (!parsed.success) {
        console.warn(`[WS Hub] Rejected malformed HEARTBEAT from ${deviceId}`);
        return;
      }
      const m = parsed.data;
      const payload: ClientHeartbeatPayload = {
        deviceId,
        hostname: m.hostname || 'Windows-PC',
        currentApp: m.currentApp || '',
        windowTitle: m.windowTitle || '',
        isIdle: Boolean(m.isIdle),
        idleSeconds: Number(m.idleSeconds || 0),
        elapsedActiveDeltaSeconds: Number(m.elapsedActiveDeltaSeconds || 0),
        utcOffsetMinutes: typeof m.utcOffsetMinutes === 'number' ? m.utcOffsetMinutes : undefined,
        autoUpdate: typeof m.autoUpdate === 'boolean' ? m.autoUpdate : undefined,
        clientVersion: typeof m.version === 'string' ? m.version : undefined,
        binaryHash: typeof m.binaryHash === 'string' ? m.binaryHash : undefined,
        platform: parsePlatform(m.platform),
        appDisplayName: typeof m.appDisplayName === 'string' ? m.appDisplayName : undefined,
        offlineReport: m.offlineReport
      };

      const {
        decision,
        status,
        device,
        child,
        usage,
        childUsage,
        childChanged,
        deviceChanged,
        offlineReportAccepted,
        effectiveTimeZone,
        nowMs
      } = this.store.recordHeartbeat(payload);

      // First heartbeat of this connection: announce the device (with version
      // and whether it is up to date) to Slack and the dashboards, exactly once.
      if (conn && !conn.announced) {
        conn.announced = true;
        void this.announceClientConnect(deviceId, payload.clientVersion, payload.binaryHash);
      }

      if (childChanged && child) {
        this.broadcastToDashboards({
          type: 'CHILD_UPDATED',
          summary: this.store.getChildSummary(child.id)
        });
      }
      if (deviceChanged) {
        this.broadcastToDashboards({
          type: 'DEVICE_UPDATED',
          device: this.store.getDeviceSummary(deviceId)
        });
      }

      // Log enforcement events on their rising edge only (per child for limits/curfew, per device for manual lock).
      this.logEnforcementTransitions(deviceId, child, decision, payload.currentApp);

      // Compute offlinePolicy only on ACKs that send it: first ACK of the
      // connection, immediately when `locked` changes, or every 30s.
      const currentLocked = getOfflineLockReason(child, device.manualLock);
      let offlinePolicy: OfflinePolicy | undefined;
      if (
        !conn ||
        conn.lastOfflinePolicySentAt === null ||
        currentLocked !== conn.lastOfflineLock ||
        nowMs - conn.lastOfflinePolicySentAt >= OFFLINE_POLICY_SEND_INTERVAL_MS
      ) {
        offlinePolicy = buildOfflinePolicy({
          policy: child,
          manualLock: device.manualLock,
          usageToday: childUsage,
          timeZone: effectiveTimeZone,
          nowMs
        });
        if (conn) {
          conn.lastOfflinePolicySentAt = nowMs;
          conn.lastOfflineLock = currentLocked;
        }
      }

      // Reply back to client with heartbeat ACK, enforcement decision, and tray status
      const wirePolicy = this.store.getEffectiveWirePolicy(deviceId);
      const response = {
        type: 'HEARTBEAT_ACK',
        decision,
        status,
        policyVersion: Date.now(),
        policy: {
          dailyGlobalLimitSeconds: wirePolicy.dailyGlobalLimitSeconds,
          bonusSecondsToday: wirePolicy.bonusSecondsToday,
          warningThresholdSeconds: wirePolicy.warningThresholdSeconds,
          emergencyLock: wirePolicy.emergencyLock
        },
        ...(offlinePolicy ? { offlinePolicy } : {}),
        ...(offlineReportAccepted !== undefined ? { offlineReportAccepted } : {})
      };
      ws.send(JSON.stringify(response));

      // Broadcast live update to all parent dashboards
      this.broadcastToDashboards({
        type: 'DEVICE_ACTIVITY_UPDATE',
        deviceId,
        childId: device.childId,
        device: this.store.getDeviceSummary(deviceId),
        session: this.store.getActiveSession(deviceId),
        usageToday: usage,
        childUsageToday: childUsage,
        decision
      });

    } else if (msg?.type === 'TELEMETRY') {
      const parsed = TelemetrySchema.safeParse(msg);
      if (!parsed.success) {
        console.warn(`[WS Hub] Rejected malformed TELEMETRY from ${deviceId}`);
        return;
      }
      const m = parsed.data;
      const event = this.store.recordTelemetry({
        deviceId,
        timestamp: new Date().toISOString(),
        type: m.telemetryType === 'YOUTUBE' ? 'YOUTUBE' : 'IM_MESSAGE',
        app: m.app || 'Unknown',
        titleOrText: m.titleOrText || '',
        details: m.details || {}
      });

      this.broadcastToDashboards({
        type: 'TELEMETRY_EVENT',
        event
      });

    } else if (msg?.type === 'LOCK_FAILED') {
      const parsed = LockFailedSchema.safeParse(msg);
      if (!parsed.success) {
        console.warn(`[WS Hub] Rejected malformed LOCK_FAILED from ${deviceId}`);
        return;
      }
      this.handleLockFailed(deviceId, parsed.data.reason);
    }
  }

  // The client could not lock the device. Alert the parent on Slack, at most
  // once per device per LOCK_FAILED_ALERT_INTERVAL_MS, naming the child if linked.
  private handleLockFailed(deviceId: string, reason: string | undefined): void {
    const cleanReason = reason ? sanitizeForSlack(reason) : '';
    console.warn(`[WS Hub] Lock failed on ${deviceId}${cleanReason ? `: ${cleanReason}` : ''}`);
    const now = Date.now();
    const last = this.lockFailedAlertAt.get(deviceId);
    if (last !== undefined && now - last < LOCK_FAILED_ALERT_INTERVAL_MS) return;
    this.lockFailedAlertAt.set(deviceId, now);
    const child = this.store.getChildForDevice(deviceId);
    const ownerTag = child ? ` (${escapeSlackText(child.name)})` : '';
    notifySlack(`🔓 *${deviceId}*${ownerTag}: the client could not lock the screen${cleanReason ? ` (${cleanReason})` : ''}. The device may still be usable.`);
  }

  // Disconnect a device's socket (if any) and drop its in-memory hub state.
  // Used when a device is removed from the dashboard.
  public disconnectClient(deviceId: string): void {
    const ws = this.clientSockets.get(deviceId);
    if (ws) {
      try { ws.close(4003, 'Device removed'); } catch { /* ignore */ }
      this.clientSockets.delete(deviceId);
    }
    this.deviceEnfState.delete(deviceId);
    this.lockFailedAlertAt.delete(deviceId);
    this.broadcastToDashboards({ type: 'DEVICE_REMOVED', deviceId });
  }

  public sendCommandToClient(deviceId: string, command: ServerCommand): boolean {
    const ws = this.clientSockets.get(deviceId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'COMMAND',
        command
      }));
      return true;
    }
    return false;
  }

  public sendCommandToChildDevices(
    childId: string,
    command: ServerCommand,
    filter?: (device: DeviceRecord) => boolean
  ): number {
    let sent = 0;
    for (const device of this.store.getDevicesForChild(childId)) {
      if (filter && !filter(device)) continue;
      if (this.sendCommandToClient(device.deviceId, command)) {
        sent++;
      }
    }
    return sent;
  }

  public broadcastChildUpdate(child: Child): void {
    for (const device of this.store.getDevicesForChild(child.id)) {
      this.sendCommandToClient(device.deviceId, {
        action: 'SYNC_POLICY',
        policy: this.store.getEffectiveWirePolicy(device.deviceId)
      });
    }

    this.broadcastToDashboards({
      type: 'CHILD_UPDATED',
      summary: this.store.getChildSummary(child.id)
    });
  }

  public broadcastChildCreated(child: Child): void {
    this.broadcastToDashboards({
      type: 'CHILD_CREATED',
      summary: this.store.getChildSummary(child.id)
    });
  }

  public broadcastChildDeleted(childId: string): void {
    this.childLockActive.delete(childId);
    this.broadcastToDashboards({
      type: 'CHILD_DELETED',
      childId
    });
  }

  public broadcastDeviceUpdate(deviceId: string): void {
    this.sendCommandToClient(deviceId, {
      action: 'SYNC_POLICY',
      policy: this.store.getEffectiveWirePolicy(deviceId)
    });

    this.broadcastToDashboards({
      type: 'DEVICE_UPDATED',
      device: this.store.getDeviceSummary(deviceId),
      children: this.store.getAllChildren()
    });
  }

  public broadcastToDashboards(data: any): void {
    const msg = JSON.stringify(data);
    for (const ws of this.dashboardSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(msg);
      }
    }
  }
}

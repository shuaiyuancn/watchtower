import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  Child,
  ChildPolicy,
  ChildSummary,
  ChildDailyUsageSummary,
  DevicePolicy,
  DeviceRecord,
  DeviceSummary,
  DailyUsageSummary,
  ActiveSession,
  TelemetryEvent,
  ClientHeartbeatPayload,
  EnforcementDecision,
  AppActivityLog,
  HourlyUsageSummary,
  AppCategory,
  Platform,
  ScreenTimeStatus
} from '../types.js';
import {
  buildScreenTimeStatus,
  createDefaultChildPolicy,
  defaultAppRulesFor,
  evaluateEnforcement,
  policyPlatform,
  resolveAppCategory,
  seedAppRules
} from './rules.js';
import {
  inferOffsetMinutesFromActivityLog,
  isValidTimeZone,
  localDateForTimeZone,
  localTodayForTimeZone,
  offsetMinutesToTimeZone
} from './timezone.js';
import { OverlapTracker } from './overlap.js';
import { validateOfflineReport } from './offline-policy.js';
import { escapeSlackText, notifySlack } from '../notify/slack.js';

// Most app identifier -> display name labels remembered per device.
export const MAX_APP_DISPLAY_NAMES = 500;
const MAX_DISPLAY_NAME_LENGTH = 128;

export interface AppDatabaseLegacy {
  policies?: Record<string, DevicePolicy>;
  dailyUsage?: Record<string, DailyUsageSummary>;
  telemetry?: TelemetryEvent[];
}

function emptyCategorySeconds(): Record<AppCategory, number> {
  return {
    Games: 0,
    Browsers: 0,
    Social: 0,
    Media: 0,
    Education: 0,
    Productivity: 0,
    System: 0,
    Other: 0
  };
}

export class WatchtowerStore {
  private db: DatabaseSync;
  private children: Map<string, Child> = new Map();
  private devices: Map<string, DeviceRecord> = new Map();
  private childDailyUsage: Map<string, ChildDailyUsageSummary> = new Map();
  private dailyUsage: Map<string, DailyUsageSummary> = new Map();
  private activeSessions: Map<string, ActiveSession> = new Map();
  private telemetryLogs: TelemetryEvent[] = [];
  private overlapTracker: OverlapTracker = new OverlapTracker();
  private lastOfflineReportIds: Map<string, string> = new Map();

  private stmtUpsertChild!: StatementSync;
  private stmtDeleteChild!: StatementSync;
  private stmtUpsertDevice!: StatementSync;
  private stmtUpdateDeviceOfflineReportId!: StatementSync;
  private stmtUpsertChildDailyUsage!: StatementSync;
  private stmtUpsertPolicy!: StatementSync;
  private stmtUpsertDailyUsage!: StatementSync;
  private stmtInsertTelemetry!: StatementSync;
  private stmtInsertActivityLog!: StatementSync;
  private stmtUpdateActivityDuration!: StatementSync;
  private stmtGetSetting!: StatementSync;
  private stmtUpsertSetting!: StatementSync;

  private lastActivityMap: Map<string, { id: string; app: string; windowTitle: string; timestampMs: number; date: string }> = new Map();

  constructor(storageDir?: string) {
    const dir = storageDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const dbPath = path.join(dir, 'watchtower.db');
    this.db = new DatabaseSync(dbPath);

    // Performance & concurrency optimizations
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);

    this.initTables();
    this.migrateSchemaIfNeeded();
    this.initStatements();
    this.initSettings();
    this.migrateFromJsonIfNeeded(dir);
    this.migrateToChildrenIfNeeded();
    this.loadFromDb();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS children (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        child_id TEXT,
        manual_lock INTEGER NOT NULL DEFAULT 0,
        platform TEXT NOT NULL DEFAULT 'windows',
        app_display_names TEXT NOT NULL DEFAULT '{}',
        last_utc_offset_minutes INTEGER,
        last_offline_report_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_devices_child_id ON devices(child_id);

      CREATE TABLE IF NOT EXISTS child_daily_usage (
        id TEXT PRIMARY KEY,
        child_id TEXT NOT NULL,
        date TEXT NOT NULL,
        total_active_seconds INTEGER NOT NULL DEFAULT 0,
        category_seconds TEXT NOT NULL,
        app_seconds TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_child_daily_usage_child_date ON child_daily_usage(child_id, date);

      CREATE TABLE IF NOT EXISTS policies (
        device_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_usage (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        date TEXT NOT NULL,
        total_active_seconds INTEGER NOT NULL DEFAULT 0,
        category_seconds TEXT NOT NULL,
        app_seconds TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_daily_usage_device_date ON daily_usage(device_id, date);

      CREATE TABLE IF NOT EXISTS app_activity_logs (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        app TEXT NOT NULL,
        window_title TEXT NOT NULL,
        category TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        hour INTEGER NOT NULL,
        duration_seconds INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_activity_device_date ON app_activity_logs(device_id, date);
      CREATE INDEX IF NOT EXISTS idx_activity_device_date_hour ON app_activity_logs(device_id, date, hour);
      CREATE INDEX IF NOT EXISTS idx_activity_device_timestamp ON app_activity_logs(device_id, timestamp);

      CREATE TABLE IF NOT EXISTS telemetry_events (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        type TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_device_time ON telemetry_events(device_id, timestamp);
    `);
  }

  private migrateSchemaIfNeeded(): void {
    const cols = this.db.prepare('PRAGMA table_info(devices);').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'last_offline_report_id')) {
      this.db.exec('ALTER TABLE devices ADD COLUMN last_offline_report_id TEXT;');
    }
  }

  private initStatements(): void {
    this.stmtUpsertChild = this.db.prepare(`
      INSERT INTO children (id, data, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at;
    `);

    this.stmtDeleteChild = this.db.prepare(`
      DELETE FROM children WHERE id = ?;
    `);

    this.stmtUpsertDevice = this.db.prepare(`
      INSERT INTO devices (device_id, child_id, manual_lock, platform, app_display_names, last_utc_offset_minutes, last_offline_report_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        child_id = excluded.child_id,
        manual_lock = excluded.manual_lock,
        platform = excluded.platform,
        app_display_names = excluded.app_display_names,
        last_utc_offset_minutes = excluded.last_utc_offset_minutes,
        last_offline_report_id = excluded.last_offline_report_id,
        updated_at = excluded.updated_at;
    `);

    this.stmtUpdateDeviceOfflineReportId = this.db.prepare(`
      UPDATE devices
      SET last_offline_report_id = ?, updated_at = ?
      WHERE device_id = ?;
    `);

    this.stmtUpsertChildDailyUsage = this.db.prepare(`
      INSERT INTO child_daily_usage (id, child_id, date, total_active_seconds, category_seconds, app_seconds, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        total_active_seconds = excluded.total_active_seconds,
        category_seconds = excluded.category_seconds,
        app_seconds = excluded.app_seconds,
        updated_at = excluded.updated_at;
    `);

    this.stmtUpsertPolicy = this.db.prepare(`
      INSERT INTO policies (device_id, data, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at;
    `);

    this.stmtUpsertDailyUsage = this.db.prepare(`
      INSERT INTO daily_usage (id, device_id, date, total_active_seconds, category_seconds, app_seconds, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        total_active_seconds = excluded.total_active_seconds,
        category_seconds = excluded.category_seconds,
        app_seconds = excluded.app_seconds,
        updated_at = excluded.updated_at;
    `);

    this.stmtInsertTelemetry = this.db.prepare(`
      INSERT INTO telemetry_events (id, device_id, type, timestamp, data)
      VALUES (?, ?, ?, ?, ?);
    `);

    this.stmtInsertActivityLog = this.db.prepare(`
      INSERT INTO app_activity_logs (id, device_id, app, window_title, category, timestamp, date, hour, duration_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);

    this.stmtUpdateActivityDuration = this.db.prepare(`
      UPDATE app_activity_logs
      SET duration_seconds = duration_seconds + ?,
          window_title = CASE WHEN ? != '' THEN ? ELSE window_title END
      WHERE id = ?;
    `);

    this.stmtGetSetting = this.db.prepare(`
      SELECT value FROM system_settings WHERE key = ?;
    `);

    this.stmtUpsertSetting = this.db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at;
    `);
  }

  private initSettings(): void {
    const existingHash = this.getSetting('dashboard_password_hash');
    const needsPassword = !existingHash || process.env.RESET_PASSWORD === 'true';

    if (needsPassword) {
      const fromEnv = process.env.ADMIN_PASSWORD;
      if (fromEnv && fromEnv.length >= 8) {
        this.setPassword(fromEnv);
        console.warn('[watchtower] Dashboard password set from ADMIN_PASSWORD env.');
      } else {
        if (fromEnv) {
          console.warn('[watchtower] ADMIN_PASSWORD is too short (min 8 chars) — generating a random password instead.');
        }
        const generated = crypto.randomBytes(9).toString('base64url'); // 12-char URL-safe secret
        this.setPassword(generated);
        console.warn(
          '\n==================================================================\n' +
          ' 🛡️  WATCHTOWER: generated dashboard password (shown once)\n' +
          `     ${generated}\n` +
          '     Store it now, then change it from the dashboard.\n' +
          '     Set ADMIN_PASSWORD to control this value on first boot.\n' +
          '==================================================================\n'
        );
        // Deliver the one-time password to the private Slack channel so it can
        // be retrieved without digging through host logs.
        notifySlack(`🔑 Watchtower generated a new dashboard password (first boot / reset):\n\`${generated}\`\nStore it and change it from the dashboard.`);
      }
    }

    if (!this.getSetting('session_secret')) {
      this.setSetting('session_secret', crypto.randomBytes(32).toString('hex'));
    }
    if (!this.getSetting('session_epoch')) {
      this.setSetting('session_epoch', '1');
    }
    // DEVICE_ENROLLMENT_SECRET, when provided, is authoritative on every boot
    // so the value is predictable for operators; otherwise keep the existing
    // one or generate a random secret on first boot.
    const envSecret = process.env.DEVICE_ENROLLMENT_SECRET;
    if (envSecret && envSecret.length >= 16) {
      if (this.getSetting('device_enrollment_secret') !== envSecret) {
        this.setSetting('device_enrollment_secret', envSecret);
      }
    } else if (!this.getSetting('device_enrollment_secret')) {
      this.setSetting('device_enrollment_secret', crypto.randomBytes(24).toString('hex'));
    }
  }

  private migrateFromJsonIfNeeded(dir: string): void {
    const jsonPath = path.join(dir, 'watchtower_data.json');
    if (!fs.existsSync(jsonPath)) return;

    const policyCountRow = this.db.prepare('SELECT COUNT(*) as count FROM policies;').get() as { count: number };
    const deviceCountRow = this.db.prepare('SELECT COUNT(*) as count FROM devices;').get() as { count: number };
    if ((policyCountRow && policyCountRow.count > 0) || (deviceCountRow && deviceCountRow.count > 0)) return;

    try {
      const raw = fs.readFileSync(jsonPath, 'utf-8');
      const parsed: AppDatabaseLegacy = JSON.parse(raw);
      const now = new Date().toISOString();

      if (parsed.policies) {
        for (const policy of Object.values(parsed.policies)) {
          this.stmtUpsertPolicy.run(policy.deviceId, JSON.stringify(policy), now);
        }
      }

      if (parsed.dailyUsage) {
        for (const usage of Object.values(parsed.dailyUsage)) {
          const key = this.getUsageKey(usage.deviceId, usage.date);
          this.stmtUpsertDailyUsage.run(
            key,
            usage.deviceId,
            usage.date,
            usage.totalActiveSeconds,
            JSON.stringify(usage.categorySeconds || {}),
            JSON.stringify(usage.appSeconds || {}),
            now
          );
        }
      }

      if (Array.isArray(parsed.telemetry)) {
        for (const item of parsed.telemetry) {
          this.stmtInsertTelemetry.run(
            item.id,
            item.deviceId,
            item.type,
            item.timestamp,
            JSON.stringify(item)
          );
        }
      }

      fs.renameSync(jsonPath, `${jsonPath}.migrated`);
      console.log('Successfully migrated legacy JSON database to SQLite!');
    } catch (err) {
      console.error('Failed migrating legacy JSON database to SQLite:', err);
    }
  }

  /**
   * One-time migration from per-device policies to the Child entity.
   *
   * When there are no children yet and legacy per-device policies exist, this:
   * 1. Creates one child named "Child".
   * 2. Links every existing device to it.
   * 3. Copies the policy of the most recently active device onto the child,
   *    and sets the child's time zone from that device's offset.
   * 4. Seeds migration-day usage on the child from the highest totalActiveSeconds
   *    among its devices that day (with that device's category and app seconds).
   * 5. Keeps all existing per-device history intact.
   *
   * Idempotent: records `children_migrated = '1'` so re-running changes nothing.
   */
  private migrateToChildrenIfNeeded(): void {
    if (this.getSetting('children_migrated') === '1') return;

    const childCountRow = this.db.prepare('SELECT COUNT(*) as count FROM children;').get() as { count: number };
    if (childCountRow && childCountRow.count > 0) {
      this.setSetting('children_migrated', '1');
      return;
    }

    const legacyPolicyRows = this.db.prepare(
      'SELECT device_id, data, updated_at FROM policies;'
    ).all() as Array<{ device_id: string; data: string; updated_at: string }>;

    if (legacyPolicyRows.length === 0) {
      // Fresh store with no existing devices: mark migrated so newly connected
      // devices stay unlinked across restarts.
      this.setSetting('children_migrated', '1');
      return;
    }

    // Gather activity recency signals to pick the most recently active device.
    const activityRows = this.db.prepare(
      'SELECT device_id, MAX(timestamp) as last_ts FROM app_activity_logs GROUP BY device_id;'
    ).all() as Array<{ device_id: string; last_ts: string }>;
    const lastActivityTs = new Map<string, string>(activityRows.map((r) => [r.device_id, r.last_ts]));

    const usageRecencyRows = this.db.prepare(
      'SELECT device_id, MAX(date) as last_date, MAX(updated_at) as last_updated FROM daily_usage WHERE total_active_seconds > 0 GROUP BY device_id;'
    ).all() as Array<{ device_id: string; last_date: string; last_updated: string }>;
    const lastUsageMap = new Map<string, { lastDate: string; lastUpdated: string }>(
      usageRecencyRows.map((r) => [r.device_id, { lastDate: r.last_date, lastUpdated: r.last_updated }])
    );

    const parsedPolicies: Array<{ deviceId: string; policy: DevicePolicy; updatedAt: string }> = [];
    for (const row of legacyPolicyRows) {
      try {
        const parsed = JSON.parse(row.data);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          console.error(`Skipping non-object legacy policy for ${row.device_id} during child migration.`);
          continue;
        }
        parsedPolicies.push({
          deviceId: row.device_id,
          policy: parsed as DevicePolicy,
          updatedAt: row.updated_at || ''
        });
      } catch (err) {
        console.error(`Skipping corrupt legacy policy for ${row.device_id} during child migration:`, err);
      }
    }

    if (parsedPolicies.length === 0) {
      this.setSetting('children_migrated', '1');
      return;
    }

    // Sort descending by recency: latest activity log -> latest usage date/update -> policy updated_at -> deviceId.
    parsedPolicies.sort((a, b) => {
      const tsA = lastActivityTs.get(a.deviceId) || '';
      const tsB = lastActivityTs.get(b.deviceId) || '';
      if (tsA !== tsB) return tsB.localeCompare(tsA);

      const uA = lastUsageMap.get(a.deviceId);
      const uB = lastUsageMap.get(b.deviceId);
      const dateA = uA?.lastDate || '';
      const dateB = uB?.lastDate || '';
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      const updA = uA?.lastUpdated || '';
      const updB = uB?.lastUpdated || '';
      if (updA !== updB) return updB.localeCompare(updA);

      if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
      return a.deviceId.localeCompare(b.deviceId);
    });

    const winner = parsedPolicies[0];
    const winningPolicy = winner.policy;

    // Infer each device's UTC offset from its latest activity log (if any),
    // or from an existing devices row if present.
    const inferDeviceOffset = (deviceId: string): number | null => {
      const existingDev = this.db.prepare(
        'SELECT last_utc_offset_minutes FROM devices WHERE device_id = ?;'
      ).get(deviceId) as { last_utc_offset_minutes: number | null } | undefined;
      if (existingDev && typeof existingDev.last_utc_offset_minutes === 'number') {
        return existingDev.last_utc_offset_minutes;
      }
      const latestLog = this.db.prepare(
        'SELECT timestamp, date, hour FROM app_activity_logs WHERE device_id = ? ORDER BY timestamp DESC LIMIT 1;'
      ).get(deviceId) as { timestamp: string; date: string; hour: number } | undefined;
      if (latestLog) {
        return inferOffsetMinutesFromActivityLog(latestLog.timestamp, latestLog.date, Number(latestLog.hour));
      }
      return null;
    };

    const winnerOffset = inferDeviceOffset(winner.deviceId);
    const childTimeZone = winnerOffset !== null ? offsetMinutesToTimeZone(winnerOffset) : 'UTC';
    const childId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const migratedChild: Child = {
      id: childId,
      name: 'Child',
      timeZone: childTimeZone,
      timeZoneAuto: winnerOffset === null,
      dailyGlobalLimitSeconds: typeof winningPolicy.dailyGlobalLimitSeconds === 'number'
        ? winningPolicy.dailyGlobalLimitSeconds
        : 86400,
      ...(winningPolicy.dailyLimitsByWeekday !== undefined
        ? { dailyLimitsByWeekday: winningPolicy.dailyLimitsByWeekday }
        : {}),
      warningThresholdSeconds: typeof winningPolicy.warningThresholdSeconds === 'number'
        ? winningPolicy.warningThresholdSeconds
        : 300,
      emergencyLock: Boolean(winningPolicy.emergencyLock),
      bonusSecondsToday: typeof winningPolicy.bonusSecondsToday === 'number'
        ? winningPolicy.bonusSecondsToday
        : 0,
      ...(winningPolicy.bonusDate ? { bonusDate: winningPolicy.bonusDate } : {}),
      bedtime: winningPolicy.bedtime
        ? { ...winningPolicy.bedtime }
        : { enabled: false, startHour: 21, startMinute: 0, endHour: 7, endMinute: 0 },
      categoryLimits: Array.isArray(winningPolicy.categoryLimits)
        ? winningPolicy.categoryLimits.map((c) => ({ ...c }))
        : [],
      appRules: Array.isArray(winningPolicy.appRules)
        ? winningPolicy.appRules.map((r) => ({ ...r }))
        : []
    };

    this.db.exec('BEGIN;');
    try {
      this.stmtUpsertChild.run(childId, JSON.stringify(migratedChild), nowIso);

      // Link every existing device to the migrated child, preserving device-owned metadata.
      for (const entry of parsedPolicies) {
        const platform = policyPlatform(entry.policy);
        const appDisplayNames = entry.policy.appDisplayNames && typeof entry.policy.appDisplayNames === 'object'
          ? entry.policy.appDisplayNames
          : {};
        const devOffset = inferDeviceOffset(entry.deviceId);
        this.stmtUpsertDevice.run(
          entry.deviceId,
          childId,
          entry.policy.emergencyLock ? 1 : 0,
          platform,
          JSON.stringify(appDisplayNames),
          devOffset,
          null,
          nowIso
        );
      }

      // Seed migration-day usage on the child from the highest device total that day.
      const migrationToday = localTodayForTimeZone(childTimeZone);
      const todayRows = this.db.prepare(`
        SELECT device_id, total_active_seconds, category_seconds, app_seconds
        FROM daily_usage
        WHERE date = ?
        ORDER BY total_active_seconds DESC;
      `).all(migrationToday) as Array<{
        device_id: string;
        total_active_seconds: number;
        category_seconds: string;
        app_seconds: string;
      }>;

      const migratedIds = new Set(parsedPolicies.map((p) => p.deviceId));
      const bestToday = todayRows.find((r) => migratedIds.has(r.device_id));
      if (bestToday && Number(bestToday.total_active_seconds) > 0) {
        this.stmtUpsertChildDailyUsage.run(
          this.getUsageKey(childId, migrationToday),
          childId,
          migrationToday,
          Number(bestToday.total_active_seconds),
          bestToday.category_seconds || JSON.stringify(emptyCategorySeconds()),
          bestToday.app_seconds || '{}',
          nowIso
        );
      }

      this.stmtUpsertSetting.run('children_migrated', '1', nowIso);
      this.db.exec('COMMIT;');
      console.log(`[watchtower] Migrated ${parsedPolicies.length} device(s) into child "Child" (${childTimeZone}).`);
    } catch (err) {
      this.db.exec('ROLLBACK;');
      console.error('Failed migrating legacy policies to Child entity:', err);
      throw err;
    }
  }

  private loadFromDb(): void {
    // 1. Load children
    const childRows = this.db.prepare('SELECT id, data FROM children;').all() as Array<{
      id: string;
      data: string;
    }>;
    for (const row of childRows) {
      try {
        const child: Child = JSON.parse(row.data);
        child.id = row.id;
        if (!child.timeZone || !isValidTimeZone(child.timeZone)) {
          child.timeZone = 'UTC';
        }
        this.children.set(row.id, child);
      } catch (e) {
        console.error('Error parsing child from SQLite:', e);
      }
    }

    // 2. Load devices
    const deviceRows = this.db.prepare(
      'SELECT device_id, child_id, manual_lock, platform, app_display_names, last_utc_offset_minutes, last_offline_report_id FROM devices;'
    ).all() as Array<{
      device_id: string;
      child_id: string | null;
      manual_lock: number;
      platform: string;
      app_display_names: string;
      last_utc_offset_minutes: number | null;
      last_offline_report_id: string | null;
    }>;
    for (const row of deviceRows) {
      try {
        const parsedNames = JSON.parse(row.app_display_names || '{}');
        const hasNames = parsedNames && typeof parsedNames === 'object' && Object.keys(parsedNames).length > 0;
        const device: DeviceRecord = {
          deviceId: row.device_id,
          childId: row.child_id && this.children.has(row.child_id) ? row.child_id : null,
          manualLock: Boolean(row.manual_lock),
          platform: policyPlatform({ platform: row.platform as Platform }),
          ...(hasNames ? { appDisplayNames: parsedNames } : {}),
          ...(typeof row.last_utc_offset_minutes === 'number'
            ? { lastUtcOffsetMinutes: row.last_utc_offset_minutes }
            : {})
        };
        this.devices.set(row.device_id, device);
        if (typeof row.last_offline_report_id === 'string' && row.last_offline_report_id) {
          this.lastOfflineReportIds.set(row.device_id, row.last_offline_report_id);
        }
      } catch (e) {
        console.error('Error parsing device from SQLite:', e);
      }
    }

    // 3. Load child daily usage
    const childUsageRows = this.db.prepare(
      'SELECT id, child_id, date, total_active_seconds, category_seconds, app_seconds FROM child_daily_usage;'
    ).all() as Array<{
      id: string;
      child_id: string;
      date: string;
      total_active_seconds: number;
      category_seconds: string;
      app_seconds: string;
    }>;
    for (const row of childUsageRows) {
      try {
        const usage: ChildDailyUsageSummary = {
          childId: row.child_id,
          date: row.date,
          totalActiveSeconds: Number(row.total_active_seconds),
          categorySeconds: { ...emptyCategorySeconds(), ...JSON.parse(row.category_seconds || '{}') },
          appSeconds: JSON.parse(row.app_seconds || '{}')
        };
        this.childDailyUsage.set(row.id, usage);
      } catch (e) {
        console.error('Error parsing child daily usage from SQLite:', e);
      }
    }

    // 4. Load per-device daily usage
    const usageRows = this.db.prepare(
      'SELECT id, device_id, date, total_active_seconds, category_seconds, app_seconds FROM daily_usage;'
    ).all() as Array<{
      id: string;
      device_id: string;
      date: string;
      total_active_seconds: number;
      category_seconds: string;
      app_seconds: string;
    }>;
    for (const row of usageRows) {
      try {
        const usage: DailyUsageSummary = {
          deviceId: row.device_id,
          date: row.date,
          totalActiveSeconds: Number(row.total_active_seconds),
          categorySeconds: { ...emptyCategorySeconds(), ...JSON.parse(row.category_seconds || '{}') },
          appSeconds: JSON.parse(row.app_seconds || '{}')
        };
        this.dailyUsage.set(row.id, usage);
      } catch (e) {
        console.error('Error parsing daily usage from SQLite:', e);
      }
    }

    // 5. Load latest telemetry events
    const telemetryRows = this.db.prepare(
      'SELECT data FROM telemetry_events ORDER BY timestamp DESC LIMIT 500;'
    ).all() as Array<{ data: string }>;
    this.telemetryLogs = [];
    for (const row of telemetryRows.reverse()) {
      try {
        this.telemetryLogs.push(JSON.parse(row.data));
      } catch (e) {
        console.error('Error parsing telemetry from SQLite:', e);
      }
    }
  }

  private getTodayDateString(): string {
    return new Date().toISOString().split('T')[0];
  }

  // Local "today" for a device: follows its child's time zone when linked,
  // or the device's own last reported offset when unlinked.
  public localTodayForDevice(deviceId: string, nowMs: number = Date.now()): string {
    const device = this.devices.get(deviceId);
    const child = device?.childId ? this.children.get(device.childId) : undefined;
    if (child) {
      return localTodayForTimeZone(child.timeZone, nowMs);
    }
    const offsetMin = this.activeSessions.get(deviceId)?.utcOffsetMinutes
      ?? device?.lastUtcOffsetMinutes
      ?? 0;
    return new Date(nowMs + offsetMin * 60000).toISOString().split('T')[0];
  }

  private getUsageKey(ownerId: string, dateStr: string): string {
    return `${ownerId}_${dateStr}`;
  }

  // ---- Child operations ----

  private persistChild(child: Child): Child {
    this.children.set(child.id, child);
    const now = new Date().toISOString();
    this.stmtUpsertChild.run(child.id, JSON.stringify(child), now);
    return child;
  }

  private rolloverChildBonus(child: Child, today: string): boolean {
    if (child.bonusDate === today) return false;
    child.bonusSecondsToday = 0;
    child.bonusDate = today;
    this.persistChild(child);
    return true;
  }

  public createChild(input: { name: string; timeZone?: string }): Child {
    const name = input.name.trim();
    if (!name || name.length > 100) {
      throw new Error('Child name must be between 1 and 100 characters');
    }

    let timeZone = 'UTC';
    let timeZoneAuto = true;
    if (input.timeZone !== undefined && input.timeZone.trim() !== '') {
      const tz = input.timeZone.trim();
      if (!isValidTimeZone(tz)) {
        throw new Error(`Invalid time zone: ${tz}`);
      }
      timeZone = tz;
      timeZoneAuto = false;
    }

    const child: Child = {
      id: crypto.randomUUID(),
      name,
      timeZone,
      timeZoneAuto,
      ...createDefaultChildPolicy()
    };
    return this.persistChild(child);
  }

  public getChild(childId: string): Child | undefined {
    const child = this.children.get(childId);
    if (!child) return undefined;
    this.rolloverChildBonus(child, localTodayForTimeZone(child.timeZone));
    return child;
  }

  public getChildForDevice(deviceId: string): Child | undefined {
    const device = this.devices.get(deviceId);
    if (!device?.childId) return undefined;
    return this.getChild(device.childId);
  }

  public getDevicesForChild(childId: string): DeviceRecord[] {
    const list: DeviceRecord[] = [];
    for (const dev of this.devices.values()) {
      if (dev.childId === childId) list.push(dev);
    }
    return list;
  }

  public updateChildMeta(childId: string, patch: { name?: string; timeZone?: string }): Child {
    const child = this.getChild(childId);
    if (!child) throw new Error('Child not found');

    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 100) {
        throw new Error('Child name must be between 1 and 100 characters');
      }
      child.name = name;
    }
    if (patch.timeZone !== undefined) {
      const tz = patch.timeZone.trim();
      if (!isValidTimeZone(tz)) {
        throw new Error(`Invalid time zone: ${tz}`);
      }
      child.timeZone = tz;
      child.timeZoneAuto = false;
    }

    return this.persistChild(child);
  }

  public updateChildPolicy(childId: string, patch: Partial<ChildPolicy>): Child {
    const existing = this.getChild(childId);
    if (!existing) throw new Error('Child not found');

    const updated: Child = {
      ...existing,
      ...patch,
      // Keep identity, metadata, and today's bonus/date controlled by their own methods.
      id: existing.id,
      name: existing.name,
      timeZone: existing.timeZone,
      timeZoneAuto: existing.timeZoneAuto,
      bonusSecondsToday: existing.bonusSecondsToday,
      bonusDate: existing.bonusDate
    };
    return this.persistChild(updated);
  }

  /**
   * Delete a child. Refused while the child still has linked devices.
   */
  public deleteChild(childId: string): { deleted: boolean; error?: 'NOT_FOUND' | 'HAS_DEVICES' } {
    if (!this.children.has(childId)) {
      return { deleted: false, error: 'NOT_FOUND' };
    }
    if (this.getDevicesForChild(childId).length > 0) {
      return { deleted: false, error: 'HAS_DEVICES' };
    }

    this.children.delete(childId);
    this.overlapTracker.clearChild(childId);
    for (const key of [...this.childDailyUsage.keys()]) {
      if (this.childDailyUsage.get(key)?.childId === childId) {
        this.childDailyUsage.delete(key);
      }
    }

    try {
      this.stmtDeleteChild.run(childId);
      this.db.prepare('DELETE FROM child_daily_usage WHERE child_id = ?;').run(childId);
    } catch (err) {
      console.error('Failed to delete child from SQLite:', err);
    }

    return { deleted: true };
  }

  // Adjust TODAY's screen time for a child only, via the per-day bonus (which
  // may go negative). Uses the child's time zone for day rollover.
  public adjustChildTime(childId: string, deltaSeconds: number): Child {
    const child = this.getChild(childId);
    if (!child) throw new Error('Child not found');
    this.rolloverChildBonus(child, localTodayForTimeZone(child.timeZone));
    child.bonusSecondsToday = (child.bonusSecondsToday || 0) + deltaSeconds;
    return this.persistChild(child);
  }

  public setChildEmergencyLock(childId: string, locked: boolean): Child {
    const child = this.getChild(childId);
    if (!child) throw new Error('Child not found');
    child.emergencyLock = locked;
    return this.persistChild(child);
  }

  public getChildDailyUsage(childId: string, dateStr?: string): ChildDailyUsageSummary {
    const child = this.children.get(childId);
    const date = dateStr || (child ? localTodayForTimeZone(child.timeZone) : this.getTodayDateString());
    const key = this.getUsageKey(childId, date);
    let usage = this.childDailyUsage.get(key);
    if (!usage) {
      usage = {
        date,
        childId,
        totalActiveSeconds: 0,
        categorySeconds: emptyCategorySeconds(),
        appSeconds: {}
      };
      this.childDailyUsage.set(key, usage);
    }
    return usage;
  }

  private persistChildDailyUsage(usage: ChildDailyUsageSummary): void {
    const key = this.getUsageKey(usage.childId, usage.date);
    const now = new Date().toISOString();
    this.stmtUpsertChildDailyUsage.run(
      key,
      usage.childId,
      usage.date,
      usage.totalActiveSeconds,
      JSON.stringify(usage.categorySeconds),
      JSON.stringify(usage.appSeconds),
      now
    );
  }

  public getChildDailyHistory(childId: string, days: number = 14): ChildDailyUsageSummary[] {
    try {
      const rows = this.db.prepare(`
        SELECT id, child_id, date, total_active_seconds, category_seconds, app_seconds
        FROM child_daily_usage
        WHERE child_id = ?
        ORDER BY date DESC
        LIMIT ?;
      `).all(childId, days) as Array<{
        id: string;
        child_id: string;
        date: string;
        total_active_seconds: number;
        category_seconds: string;
        app_seconds: string;
      }>;

      return rows.map((r) => ({
        childId: r.child_id,
        date: r.date,
        totalActiveSeconds: Number(r.total_active_seconds),
        categorySeconds: { ...emptyCategorySeconds(), ...JSON.parse(r.category_seconds || '{}') },
        appSeconds: JSON.parse(r.app_seconds || '{}')
      }));
    } catch (err) {
      console.error('Error fetching child daily history from SQLite:', err);
      return [];
    }
  }

  public getChildSummary(childId: string): ChildSummary | undefined {
    const child = this.getChild(childId);
    if (!child) return undefined;
    const today = localTodayForTimeZone(child.timeZone);
    const linkedDevices = this.getDevicesForChild(childId).map((d) => this.getDeviceSummary(d.deviceId));
    return {
      child,
      usageToday: this.getChildDailyUsage(childId, today),
      devices: linkedDevices
    };
  }

  public getAllChildren(): ChildSummary[] {
    const list: ChildSummary[] = [];
    for (const childId of this.children.keys()) {
      const summary = this.getChildSummary(childId);
      if (summary) list.push(summary);
    }
    return list;
  }

  // ---- Device operations ----

  private persistDevice(device: DeviceRecord): DeviceRecord {
    this.devices.set(device.deviceId, device);
    const now = new Date().toISOString();
    this.stmtUpsertDevice.run(
      device.deviceId,
      device.childId,
      device.manualLock ? 1 : 0,
      device.platform,
      JSON.stringify(device.appDisplayNames || {}),
      typeof device.lastUtcOffsetMinutes === 'number' ? device.lastUtcOffsetMinutes : null,
      this.lastOfflineReportIds.get(device.deviceId) ?? null,
      now
    );
    return device;
  }

  public hasDevice(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  public getDevice(deviceId: string): DeviceRecord | undefined {
    return this.devices.get(deviceId);
  }

  /**
   * Ensure a device record exists in the store (unlinked by default).
   * Returns `{ device, isNew }`.
   */
  public ensureDevice(deviceId: string, platform?: Platform): { device: DeviceRecord; isNew: boolean } {
    const existing = this.devices.get(deviceId);
    if (existing) {
      return { device: existing, isNew: false };
    }
    const device: DeviceRecord = {
      deviceId,
      childId: null,
      manualLock: false,
      platform: platform ?? 'windows'
    };
    this.persistDevice(device);
    return { device, isNew: true };
  }

  /**
   * Record the platform a device reported (WebSocket connect or HEARTBEAT).
   * Creates the device record if new. An absent platform changes nothing.
   * Returns true if a stored device record changed.
   */
  public reportPlatform(deviceId: string, platform: Platform | undefined): boolean {
    if (!platform) return false;
    const { device, isNew } = this.ensureDevice(deviceId, platform);
    if (isNew) return true;
    if (device.platform === platform) return false;
    device.platform = platform;
    this.persistDevice(device);
    return true;
  }

  /**
   * Link a device to a child, move it to another child, or unlink it (childId = null).
   * Usage already recorded stays with its previous owner; any legacy per-device
   * policy row is discarded.
   */
  public linkDeviceToChild(deviceId: string, childId: string | null): DeviceRecord {
    if (childId !== null && !this.children.has(childId)) {
      throw new Error('Child not found');
    }
    const { device } = this.ensureDevice(deviceId);
    device.childId = childId;
    this.persistDevice(device);

    // Discard any legacy per-device policy row for this device.
    try {
      this.db.prepare('DELETE FROM policies WHERE device_id = ?;').run(deviceId);
    } catch {
      // ignore
    }

    // When a child has no explicit time zone yet, inherit it from the first
    // linked device's reported offset (if already known).
    if (childId !== null) {
      const child = this.children.get(childId);
      const offset = this.activeSessions.get(deviceId)?.utcOffsetMinutes ?? device.lastUtcOffsetMinutes;
      if (child && child.timeZoneAuto && typeof offset === 'number') {
        child.timeZone = offsetMinutesToTimeZone(offset);
        child.timeZoneAuto = false;
        this.persistChild(child);
      }
    }

    return device;
  }

  public setDeviceManualLock(deviceId: string, locked: boolean): DeviceRecord {
    const { device } = this.ensureDevice(deviceId);
    device.manualLock = Boolean(locked);
    return this.persistDevice(device);
  }

  /**
   * Construct a wire-format DevicePolicy snapshot for SYNC_POLICY / HEARTBEAT_ACK
   * so installed Windows and macOS clients keep working without changes.
   */
  public getEffectiveWirePolicy(deviceId: string): DevicePolicy {
    const { device } = this.ensureDevice(deviceId);
    const child = device.childId ? this.getChild(device.childId) : undefined;
    if (child) {
      return {
        deviceId,
        dailyGlobalLimitSeconds: child.dailyGlobalLimitSeconds,
        dailyLimitsByWeekday: child.dailyLimitsByWeekday,
        warningThresholdSeconds: child.warningThresholdSeconds,
        emergencyLock: Boolean(child.emergencyLock || device.manualLock),
        bonusSecondsToday: child.bonusSecondsToday,
        bonusDate: child.bonusDate,
        bedtime: child.bedtime,
        categoryLimits: child.categoryLimits,
        appRules: child.appRules,
        platform: device.platform,
        ...(device.appDisplayNames ? { appDisplayNames: device.appDisplayNames } : {})
      };
    }

    // Unlinked device: no limits, bedtime or app rules; manual lock only.
    return {
      deviceId,
      dailyGlobalLimitSeconds: 86400,
      warningThresholdSeconds: 300,
      emergencyLock: device.manualLock,
      bonusSecondsToday: 0,
      bedtime: {
        enabled: false,
        startHour: 21,
        startMinute: 0,
        endHour: 7,
        endMinute: 0
      },
      categoryLimits: [],
      appRules: seedAppRules(device.platform),
      platform: device.platform,
      ...(device.appDisplayNames ? { appDisplayNames: device.appDisplayNames } : {})
    };
  }

  // Remember the display name a client reported for an app identifier, so the
  // dashboard can label it. Display only. Returns true if the device changed.
  private rememberDisplayName(device: DeviceRecord, normApp: string, displayName: string | undefined): boolean {
    const name = (displayName || '').trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
    if (!normApp || !name || name.toLowerCase() === normApp) return false;
    const names = device.appDisplayNames ?? {};
    if (names[normApp] === name) return false;
    if (!(normApp in names)) {
      const keys = Object.keys(names);
      // Drop the oldest labels once the cap is reached.
      for (let i = 0; i <= keys.length - MAX_APP_DISPLAY_NAMES; i++) {
        delete names[keys[i]];
      }
    }
    names[normApp] = name;
    device.appDisplayNames = names;
    this.persistDevice(device);
    return true;
  }

  public getDailyUsage(deviceId: string, dateStr: string = this.localTodayForDevice(deviceId)): DailyUsageSummary {
    const key = this.getUsageKey(deviceId, dateStr);
    let usage = this.dailyUsage.get(key);
    if (!usage) {
      usage = {
        date: dateStr,
        deviceId,
        totalActiveSeconds: 0,
        categorySeconds: emptyCategorySeconds(),
        appSeconds: {}
      };
      this.dailyUsage.set(key, usage);
    }
    return usage;
  }

  private persistDailyUsage(usage: DailyUsageSummary): void {
    const key = this.getUsageKey(usage.deviceId, usage.date);
    const now = new Date().toISOString();
    this.stmtUpsertDailyUsage.run(
      key,
      usage.deviceId,
      usage.date,
      usage.totalActiveSeconds,
      JSON.stringify(usage.categorySeconds),
      JSON.stringify(usage.appSeconds),
      now
    );
  }

  private applyOfflineReport(
    deviceId: string,
    child: Child | null,
    rawReport: unknown,
    nowMs: number,
    resolveDate: (atMs: number) => string
  ): string | undefined {
    const validated = validateOfflineReport(rawReport, nowMs, resolveDate);
    if (!validated) return undefined;
    if (!validated.valid) return validated.id;

    // Already accepted this report id from this device: do not double-count.
    if (this.lastOfflineReportIds.get(deviceId) === validated.id) {
      return validated.id;
    }

    const nowIso = new Date(nowMs).toISOString();
    const deviceUpdates: Array<{ key: string; usage: DailyUsageSummary }> = [];
    const childUpdates: Array<{ key: string; usage: ChildDailyUsageSummary }> = [];

    for (const [date, seconds] of validated.byDate) {
      if (seconds <= 0) continue;

      const devKey = this.getUsageKey(deviceId, date);
      const existingDev = this.dailyUsage.get(devKey);
      const updatedDev: DailyUsageSummary = existingDev
        ? { ...existingDev, totalActiveSeconds: existingDev.totalActiveSeconds + seconds }
        : {
            date,
            deviceId,
            totalActiveSeconds: seconds,
            categorySeconds: emptyCategorySeconds(),
            appSeconds: {}
          };
      deviceUpdates.push({ key: devKey, usage: updatedDev });

      if (child) {
        const childKey = this.getUsageKey(child.id, date);
        const existingChild = this.childDailyUsage.get(childKey);
        const updatedChild: ChildDailyUsageSummary = existingChild
          ? { ...existingChild, totalActiveSeconds: existingChild.totalActiveSeconds + seconds }
          : {
              date,
              childId: child.id,
              totalActiveSeconds: seconds,
              categorySeconds: emptyCategorySeconds(),
              appSeconds: {}
            };
        childUpdates.push({ key: childKey, usage: updatedChild });
      }
    }

    this.db.exec('BEGIN;');
    try {
      for (const { key, usage } of deviceUpdates) {
        this.stmtUpsertDailyUsage.run(
          key,
          usage.deviceId,
          usage.date,
          usage.totalActiveSeconds,
          JSON.stringify(usage.categorySeconds),
          JSON.stringify(usage.appSeconds),
          nowIso
        );
      }
      for (const { key, usage } of childUpdates) {
        this.stmtUpsertChildDailyUsage.run(
          key,
          usage.childId,
          usage.date,
          usage.totalActiveSeconds,
          JSON.stringify(usage.categorySeconds),
          JSON.stringify(usage.appSeconds),
          nowIso
        );
      }
      this.stmtUpdateDeviceOfflineReportId.run(validated.id, nowIso, deviceId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    for (const { key, usage } of deviceUpdates) {
      this.dailyUsage.set(key, usage);
    }
    for (const { key, usage } of childUpdates) {
      this.childDailyUsage.set(key, usage);
    }
    this.lastOfflineReportIds.set(deviceId, validated.id);

    return validated.id;
  }

  public recordHeartbeat(payload: ClientHeartbeatPayload): {
    decision: EnforcementDecision;
    status: ScreenTimeStatus;
    device: DeviceRecord;
    child: Child | null;
    usage: DailyUsageSummary;
    childUsage: ChildDailyUsageSummary | null;
    childChanged: boolean;
    deviceChanged: boolean;
    offlineReportAccepted?: string;
    effectiveTimeZone: string;
    nowMs: number;
  } {
    const nowMs = Date.now();
    const { device, isNew } = this.ensureDevice(payload.deviceId, payload.platform);
    const platformChanged = this.reportPlatform(payload.deviceId, payload.platform);
    const normApp = (payload.currentApp || '').trim().toLowerCase();
    const displayNameChanged = this.rememberDisplayName(device, normApp, payload.appDisplayName);

    let offsetPersisted = false;
    if (typeof payload.utcOffsetMinutes === 'number' && device.lastUtcOffsetMinutes !== payload.utcOffsetMinutes) {
      device.lastUtcOffsetMinutes = payload.utcOffsetMinutes;
      this.persistDevice(device);
      offsetPersisted = true;
    }
    const deviceChanged = isNew || platformChanged || displayNameChanged || offsetPersisted;

    const child = device.childId ? this.children.get(device.childId) ?? null : null;
    let childChanged = false;

    // If the child has not yet acquired a time zone, take it from this first
    // device's reported offset before computing local time.
    if (child && child.timeZoneAuto && typeof payload.utcOffsetMinutes === 'number') {
      child.timeZone = offsetMinutesToTimeZone(payload.utcOffsetMinutes);
      child.timeZoneAuto = false;
      this.persistChild(child);
      childChanged = true;
    }

    // Linked devices follow their child's time zone; unlinked devices follow
    // their own reported UTC offset.
    const reportedOffsetMin = typeof payload.utcOffsetMinutes === 'number' ? payload.utcOffsetMinutes : 0;
    const effectiveTimeZone = child ? child.timeZone : offsetMinutesToTimeZone(reportedOffsetMin);
    const localNow = child
      ? localDateForTimeZone(child.timeZone, nowMs)
      : new Date(nowMs + reportedOffsetMin * 60000);
    const today = localNow.toISOString().split('T')[0];

    if (child) {
      if (this.rolloverChildBonus(child, today)) {
        childChanged = true;
      }
    }

    // Apply any offline screen-time report BEFORE computing enforcement & status
    // so the ACK immediately reflects the added time.
    let offlineReportAccepted: string | undefined;
    if (payload.offlineReport !== undefined) {
      const resolveDate = (atMs: number) =>
        child
          ? localTodayForTimeZone(child.timeZone, atMs)
          : new Date(atMs + reportedOffsetMin * 60000).toISOString().split('T')[0];
      offlineReportAccepted = this.applyOfflineReport(
        payload.deviceId,
        child,
        payload.offlineReport,
        nowMs,
        resolveDate
      );
    }

    const deviceUsage = this.getDailyUsage(payload.deviceId, today);
    const childUsage = child ? this.getChildDailyUsage(child.id, today) : null;

    const delta = Math.max(0, Math.min(payload.elapsedActiveDeltaSeconds || 0, 60)); // safety cap
    const { category } = resolveAppCategory(normApp, child, device.platform);

    if (!payload.isIdle && delta > 0 && normApp) {
      // 1. Always accumulate per-device usage
      deviceUsage.totalActiveSeconds += delta;
      deviceUsage.categorySeconds[category] = (deviceUsage.categorySeconds[category] || 0) + delta;
      deviceUsage.appSeconds[normApp] = (deviceUsage.appSeconds[normApp] || 0) + delta;

      // 2. If linked, merge overlapping use into the child's shared usage record
      if (child && childUsage) {
        const startMs = nowMs - delta * 1000;
        const addedTotal = this.overlapTracker.recordInterval(child.id, today, 'total', device.deviceId, startMs, nowMs);
        const addedCategory = this.overlapTracker.recordInterval(child.id, today, `cat:${category}`, device.deviceId, startMs, nowMs);
        const addedApp = this.overlapTracker.recordInterval(child.id, today, `app:${normApp}`, device.deviceId, startMs, nowMs);

        if (addedTotal > 0) {
          childUsage.totalActiveSeconds += addedTotal;
        }
        if (addedCategory > 0) {
          childUsage.categorySeconds[category] = (childUsage.categorySeconds[category] || 0) + addedCategory;
        }
        if (addedApp > 0) {
          childUsage.appSeconds[normApp] = (childUsage.appSeconds[normApp] || 0) + addedApp;
        }
        this.persistChildDailyUsage(childUsage);
      }

      // 3. Record chronological per-device activity log or extend continuous block
      try {
        const now = new Date(nowMs);
        const last = this.lastActivityMap.get(payload.deviceId);
        const winTitle = payload.windowTitle || '';

        // If same app, same date, and last recorded heartbeat was within 30 seconds, merge duration
        if (last && last.app === normApp && last.date === today && (nowMs - last.timestampMs) < 30000) {
          this.stmtUpdateActivityDuration.run(delta, winTitle, winTitle, last.id);
          last.timestampMs = nowMs;
          if (winTitle) {
            last.windowTitle = winTitle;
          }
        } else {
          // New continuous activity block
          const activityId = `${payload.deviceId}_${nowMs}_${Math.random().toString(36).substring(2, 7)}`;
          this.stmtInsertActivityLog.run(
            activityId,
            payload.deviceId,
            normApp,
            winTitle,
            category,
            now.toISOString(),
            today,
            localNow.getUTCHours(),
            delta
          );
          this.lastActivityMap.set(payload.deviceId, {
            id: activityId,
            app: normApp,
            windowTitle: winTitle,
            timestampMs: nowMs,
            date: today
          });
        }
      } catch (err) {
        console.error('Failed to insert/update activity log:', err);
      }
    } else if (payload.isIdle) {
      // Device is idle, reset continuous session for next active app
      this.lastActivityMap.delete(payload.deviceId);
    }

    // Tamper signals stay per device and name the child (if linked).
    const prevSession = this.activeSessions.get(payload.deviceId);
    const ownerTag = child ? ` (${escapeSlackText(child.name)})` : ' (unlinked)';
    if (prevSession && typeof prevSession.utcOffsetMinutes === 'number'
        && prevSession.utcOffsetMinutes !== reportedOffsetMin) {
      notifySlack(`🕗 *${payload.deviceId}*${ownerTag}: reported timezone offset changed ${prevSession.utcOffsetMinutes} → ${reportedOffsetMin} min (possible curfew-dodge).`);
    }
    if (payload.autoUpdate === false
        && (prevSession?.autoUpdate === undefined || prevSession.autoUpdate === true)) {
      notifySlack(`⚠️ *${payload.deviceId}*${ownerTag}: client auto-update is DISABLED (tamper signal).`);
    }

    // Update active session
    this.activeSessions.set(payload.deviceId, {
      deviceId: payload.deviceId,
      currentApp: payload.currentApp,
      appDisplayName: payload.appDisplayName?.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) || undefined,
      windowTitle: payload.windowTitle,
      category,
      isIdle: payload.isIdle,
      idleSeconds: payload.idleSeconds,
      lastHeartbeat: new Date(nowMs).toISOString(),
      connected: true,
      utcOffsetMinutes: reportedOffsetMin,
      autoUpdate: payload.autoUpdate,
      clientVersion: payload.clientVersion ?? prevSession?.clientVersion,
      binaryHash: payload.binaryHash ?? prevSession?.binaryHash,
      // isLatest is derived asynchronously (see markDeviceVersionStatus); carry
      // the previous value forward so it is not cleared on every heartbeat.
      isLatest: prevSession?.isLatest ?? null
    });

    const decision = evaluateEnforcement(
      child,
      childUsage,
      payload.currentApp,
      localNow,
      { manualLock: device.manualLock, platform: device.platform }
    );
    const status = buildScreenTimeStatus(child, childUsage, decision, localNow);
    this.persistDailyUsage(deviceUsage);

    return {
      decision,
      status,
      device,
      child,
      usage: deviceUsage,
      childUsage,
      childChanged,
      deviceChanged,
      ...(offlineReportAccepted !== undefined ? { offlineReportAccepted } : {}),
      effectiveTimeZone,
      nowMs
    };
  }

  public getTimeline(deviceId: string, date: string = this.localTodayForDevice(deviceId), limit: number = 1000, hour?: number): AppActivityLog[] {
    try {
      let sql = `
        SELECT id, device_id, app, window_title, category, timestamp, date, hour, duration_seconds
        FROM app_activity_logs
        WHERE device_id = ? AND date = ?
      `;
      const params: (string | number)[] = [deviceId, date];

      if (hour !== undefined && hour !== null) {
        sql += ` AND hour = ?\n`;
        params.push(hour);
      }

      sql += ` ORDER BY timestamp ASC;`;

      const rows = this.db.prepare(sql).all(...params) as Array<{
        id: string;
        device_id: string;
        app: string;
        window_title: string;
        category: string;
        timestamp: string;
        date: string;
        hour: number;
        duration_seconds: number;
      }>;

      if (rows.length === 0) return [];

      const coalesced: AppActivityLog[] = [];
      let current: AppActivityLog | null = null;

      for (const r of rows) {
        const itemTime = new Date(r.timestamp).getTime();
        const durationSec = Math.max(1, Number(r.duration_seconds));
        const itemEndTime = itemTime + durationSec * 1000;

        if (current) {
          const currentTime = new Date(current.timestamp).getTime();
          const currentEndTime = current.endTime ? new Date(current.endTime).getTime() : currentTime + current.durationSeconds * 1000;

          const gapMs = itemTime - currentEndTime;
          const isContiguous = gapMs >= -5000 && gapMs <= 90000;

          if (current.app.toLowerCase() === r.app.toLowerCase() && isContiguous) {
            current.durationSeconds += durationSec;
            current.endTime = new Date(Math.max(currentEndTime, itemEndTime)).toISOString();
            if (r.window_title && r.window_title.trim() && (!current.windowTitle || current.windowTitle === '<No title>' || current.windowTitle.length < r.window_title.length)) {
              current.windowTitle = r.window_title;
            }
            continue;
          } else {
            coalesced.push(current);
            current = null;
          }
        }

        current = {
          id: r.id,
          deviceId: r.device_id,
          app: r.app,
          windowTitle: r.window_title,
          category: r.category as AppCategory,
          timestamp: r.timestamp,
          endTime: new Date(itemEndTime).toISOString(),
          date: r.date,
          hour: Number(r.hour),
          durationSeconds: durationSec
        };
      }

      if (current) {
        coalesced.push(current);
      }

      return coalesced.reverse().slice(0, limit);
    } catch (err) {
      console.error('Error fetching timeline from SQLite:', err);
      return [];
    }
  }

  public getHourlyBreakdown(deviceId: string, date: string = this.localTodayForDevice(deviceId)): HourlyUsageSummary[] {
    const hourlyMap = new Map<number, HourlyUsageSummary>();
    for (let h = 0; h < 24; h++) {
      hourlyMap.set(h, {
        hour: h,
        totalSeconds: 0,
        categorySeconds: {},
        appSeconds: {}
      });
    }

    try {
      const rows = this.db.prepare(`
        SELECT hour, app, category, SUM(duration_seconds) as total_seconds
        FROM app_activity_logs
        WHERE device_id = ? AND date = ?
        GROUP BY hour, app, category
        ORDER BY hour ASC;
      `).all(deviceId, date) as Array<{
        hour: number;
        app: string;
        category: string;
        total_seconds: number;
      }>;

      for (const row of rows) {
        const h = Number(row.hour);
        const entry = hourlyMap.get(h);
        if (entry) {
          const secs = Number(row.total_seconds);
          const cat = row.category as AppCategory;
          entry.totalSeconds += secs;
          entry.categorySeconds[cat] = (entry.categorySeconds[cat] || 0) + secs;
          entry.appSeconds[row.app] = (entry.appSeconds[row.app] || 0) + secs;
        }
      }
    } catch (err) {
      console.error('Error fetching hourly breakdown from SQLite:', err);
    }

    return Array.from(hourlyMap.values());
  }

  public getDailyHistory(deviceId: string, days: number = 14): DailyUsageSummary[] {
    try {
      const rows = this.db.prepare(`
        SELECT id, device_id, date, total_active_seconds, category_seconds, app_seconds
        FROM daily_usage
        WHERE device_id = ?
        ORDER BY date DESC
        LIMIT ?;
      `).all(deviceId, days) as Array<{
        id: string;
        device_id: string;
        date: string;
        total_active_seconds: number;
        category_seconds: string;
        app_seconds: string;
      }>;

      return rows.map((r) => ({
        deviceId: r.device_id,
        date: r.date,
        totalActiveSeconds: Number(r.total_active_seconds),
        categorySeconds: { ...emptyCategorySeconds(), ...JSON.parse(r.category_seconds || '{}') },
        appSeconds: JSON.parse(r.app_seconds || '{}')
      }));
    } catch (err) {
      console.error('Error fetching daily history from SQLite:', err);
      return [];
    }
  }

  private static readonly VALID_CATEGORIES: AppCategory[] = [
    'Games', 'Browsers', 'Social', 'Media', 'Education', 'Productivity', 'System', 'Other'
  ];

  public static isValidCategory(c: string): c is AppCategory {
    return (WatchtowerStore.VALID_CATEGORIES as string[]).includes(c);
  }

  /**
   * Persist an app -> category override on the child's policy and retroactively
   * re-label stored activity so the child's and its linked devices' timelines
   * and category totals reflect it.
   */
  public reassignChildAppCategory(childId: string, app: string, newCategory: AppCategory): Child {
    const norm = app.trim().toLowerCase();
    const child = this.getChild(childId);
    if (!child) throw new Error('Child not found');

    const linkedDevices = this.getDevicesForChild(childId);
    const linkedDeviceIds = new Set(linkedDevices.map((d) => d.deviceId));

    // Resolve the app's previous category across custom rules and built-in lists.
    const winResolved = resolveAppCategory(norm, child, 'windows');
    const macResolved = resolveAppCategory(norm, child, 'macos');
    const oldCategory = winResolved.rule ? winResolved.category : macResolved.category;

    // Look up a human-readable display name from any linked device or built-in list.
    let rememberedLabel: string | undefined;
    for (const d of linkedDevices) {
      if (d.appDisplayNames?.[norm]) {
        rememberedLabel = d.appDisplayNames[norm];
        break;
      }
    }

    const existing = child.appRules.find((r) => r.executableName.toLowerCase() === norm);
    if (existing) {
      existing.category = newCategory;
    } else {
      const known =
        defaultAppRulesFor('windows').find((r) => r.executableName.toLowerCase() === norm) ||
        defaultAppRulesFor('macos').find((r) => r.executableName.toLowerCase() === norm);
      child.appRules.push({
        executableName: app,
        displayName: known?.displayName || rememberedLabel || app,
        category: newCategory,
        ...(known?.dailyLimitSeconds ? { dailyLimitSeconds: known.dailyLimitSeconds } : {}),
        ...(known?.isBlockedAlways ? { isBlockedAlways: known.isBlockedAlways } : {})
      });
    }
    this.persistChild(child);

    if (oldCategory === newCategory) {
      return child;
    }

    // Re-label historical activity logs for all currently linked devices.
    try {
      const stmt = this.db.prepare(
        'UPDATE app_activity_logs SET category = ? WHERE device_id = ? AND LOWER(app) = ?;'
      );
      for (const devId of linkedDeviceIds) {
        stmt.run(newCategory, devId, norm);
      }
    } catch (err) {
      console.error('Failed to re-label activity logs during category reassign:', err);
    }

    // Re-bucket this app's seconds in the child's daily summaries.
    for (const usage of this.childDailyUsage.values()) {
      if (usage.childId !== childId) continue;
      const secs = usage.appSeconds[norm] || 0;
      if (secs <= 0) continue;
      usage.categorySeconds[oldCategory] = Math.max(0, (usage.categorySeconds[oldCategory] || 0) - secs);
      usage.categorySeconds[newCategory] = (usage.categorySeconds[newCategory] || 0) + secs;
      this.persistChildDailyUsage(usage);
    }

    // Re-bucket this app's seconds in each linked device's daily summaries.
    for (const usage of this.dailyUsage.values()) {
      if (!linkedDeviceIds.has(usage.deviceId)) continue;
      const secs = usage.appSeconds[norm] || 0;
      if (secs <= 0) continue;
      usage.categorySeconds[oldCategory] = Math.max(0, (usage.categorySeconds[oldCategory] || 0) - secs);
      usage.categorySeconds[newCategory] = (usage.categorySeconds[newCategory] || 0) + secs;
      this.persistDailyUsage(usage);
    }

    // Reflect on live sessions of linked devices running this app.
    for (const devId of linkedDeviceIds) {
      const session = this.activeSessions.get(devId);
      if (session && (session.currentApp || '').trim().toLowerCase() === norm) {
        session.category = newCategory;
      }
    }

    return child;
  }

  // Permanently remove a device and all of its per-device stored data.
  // Any usage already recorded on its child stays with the child.
  public deleteDevice(deviceId: string): void {
    this.devices.delete(deviceId);
    this.activeSessions.delete(deviceId);
    this.lastActivityMap.delete(deviceId);
    this.lastOfflineReportIds.delete(deviceId);
    for (const key of [...this.dailyUsage.keys()]) {
      if (this.dailyUsage.get(key)?.deviceId === deviceId) {
        this.dailyUsage.delete(key);
      }
    }
    this.telemetryLogs = this.telemetryLogs.filter((e) => e.deviceId !== deviceId);

    try {
      this.db.prepare('DELETE FROM devices WHERE device_id = ?;').run(deviceId);
      this.db.prepare('DELETE FROM policies WHERE device_id = ?;').run(deviceId);
      this.db.prepare('DELETE FROM daily_usage WHERE device_id = ?;').run(deviceId);
      this.db.prepare('DELETE FROM app_activity_logs WHERE device_id = ?;').run(deviceId);
      this.db.prepare('DELETE FROM telemetry_events WHERE device_id = ?;').run(deviceId);
    } catch (err) {
      console.error('Failed to delete device from SQLite:', err);
    }
  }

  public recordTelemetry(event: Omit<TelemetryEvent, 'id'>): TelemetryEvent {
    const fullEvent: TelemetryEvent = {
      ...event,
      id: `${Date.now()}-${Math.random().toString(36).substring(2, 7)}`
    };
    this.telemetryLogs.push(fullEvent);
    if (this.telemetryLogs.length > 500) {
      this.telemetryLogs = this.telemetryLogs.slice(-500);
    }
    this.stmtInsertTelemetry.run(
      fullEvent.id,
      fullEvent.deviceId,
      fullEvent.type,
      fullEvent.timestamp,
      JSON.stringify(fullEvent)
    );
    return fullEvent;
  }

  public getTelemetry(deviceId?: string, limit: number = 50, date?: string, type?: string): TelemetryEvent[] {
    try {
      let query = 'SELECT data FROM telemetry_events WHERE 1=1';
      const params: any[] = [];
      if (deviceId) {
        query += ' AND device_id = ?';
        params.push(deviceId);
      }
      if (date) {
        query += ' AND timestamp LIKE ?';
        params.push(`${date}%`);
      }
      if (type) {
        query += ' AND type = ?';
        params.push(type);
      }
      query += ' ORDER BY timestamp DESC LIMIT ?;';
      params.push(limit);

      const rows = this.db.prepare(query).all(...params) as Array<{ data: string }>;
      return rows.map((r) => JSON.parse(r.data));
    } catch (err) {
      console.error('Error fetching telemetry from SQLite:', err);
      let list = this.telemetryLogs;
      if (deviceId) {
        list = list.filter((e) => e.deviceId === deviceId);
      }
      if (date) {
        list = list.filter((e) => e.timestamp.startsWith(date));
      }
      if (type) {
        list = list.filter((e) => e.type === type);
      }
      return list.slice(-limit).reverse();
    }
  }

  public getActiveSession(deviceId: string): ActiveSession | undefined {
    return this.activeSessions.get(deviceId);
  }

  // Record whether a device's reported binary matches the latest release. Set
  // once per connection after the latest-release hash has been resolved.
  public markDeviceVersionStatus(
    deviceId: string,
    clientVersion: string | undefined,
    binaryHash: string | undefined,
    isLatest: boolean | null
  ): void {
    const session = this.activeSessions.get(deviceId);
    if (!session) return;
    if (clientVersion !== undefined) session.clientVersion = clientVersion;
    if (binaryHash !== undefined) session.binaryHash = binaryHash;
    session.isLatest = isLatest;
  }

  public getDeviceSummary(deviceId: string): DeviceSummary {
    const { device } = this.ensureDevice(deviceId);
    return {
      deviceId,
      childId: device.childId,
      manualLock: device.manualLock,
      platform: device.platform,
      ...(device.appDisplayNames ? { appDisplayNames: device.appDisplayNames } : {}),
      session: this.activeSessions.get(deviceId),
      usageToday: this.getDailyUsage(deviceId, this.localTodayForDevice(deviceId))
    };
  }

  public getAllDevices(): DeviceSummary[] {
    const list: DeviceSummary[] = [];
    const deviceIds = new Set<string>([
      ...this.devices.keys(),
      ...this.activeSessions.keys()
    ]);

    for (const deviceId of deviceIds) {
      list.push(this.getDeviceSummary(deviceId));
    }

    return list;
  }

  public getSetting(key: string): string | null {
    try {
      const row = this.stmtGetSetting.get(key) as { value: string } | undefined;
      return row ? row.value : null;
    } catch {
      return null;
    }
  }

  public setSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.stmtUpsertSetting.run(key, value, now);
  }

  public verifyPassword(password: string): boolean {
    if (!password || typeof password !== 'string') return false;
    const salt = this.getSetting('dashboard_password_salt');
    const hash = this.getSetting('dashboard_password_hash');
    if (!salt || !hash) return false;

    try {
      const computed = crypto.scryptSync(password, salt, 64).toString('hex');
      const bufA = Buffer.from(computed, 'hex');
      const bufB = Buffer.from(hash, 'hex');
      if (bufA.length !== bufB.length) return false;
      return crypto.timingSafeEqual(bufA, bufB);
    } catch {
      return false;
    }
  }

  public setPassword(newPassword: string): void {
    if (!newPassword || typeof newPassword !== 'string') {
      throw new Error('Password must be a non-empty string');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(newPassword, salt, 64).toString('hex');
    this.setSetting('dashboard_password_salt', salt);
    this.setSetting('dashboard_password_hash', hash);
  }

  private requireSecret(key: string): string {
    const secret = this.getSetting(key);
    if (!secret) {
      // Fail closed rather than signing with a predictable constant.
      throw new Error(`[watchtower] Missing required secret "${key}". Refusing to issue/verify tokens.`);
    }
    return secret;
  }

  private getSessionTtlMs(): number {
    const hours = parseInt(process.env.SESSION_TTL_HOURS || '4', 10);
    const safe = Number.isFinite(hours) && hours > 0 ? hours : 4;
    return safe * 60 * 60 * 1000;
  }

  private getSessionEpoch(): number {
    return parseInt(this.getSetting('session_epoch') || '1', 10) || 1;
  }

  /** Invalidate every existing session token (logout-all / password change). */
  public revokeAllSessions(): void {
    this.setSetting('session_epoch', String(this.getSessionEpoch() + 1));
  }

  public createSessionToken(): string {
    const secret = this.requireSecret('session_secret');
    const epoch = this.getSessionEpoch();
    // payload: issuedAtMs.epoch.nonce
    const payload = `${Date.now()}.${epoch}.${crypto.randomBytes(16).toString('hex')}`;
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return `${payload}.${signature}`;
  }

  public verifySessionToken(token: string): boolean {
    if (!token || typeof token !== 'string') return false;
    const idx = token.lastIndexOf('.');
    if (idx <= 0) return false;
    const payload = token.slice(0, idx);
    const signature = token.slice(idx + 1);

    const fields = payload.split('.');
    if (fields.length !== 3) return false;
    const [issuedAtStr, epochStr] = fields;

    let secret: string;
    try {
      secret = this.requireSecret('session_secret');
    } catch {
      return false;
    }

    try {
      const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      // Reject anything that isn't exactly the expected hex signature so a
      // tampered/padded suffix can't slip past lenient hex parsing.
      if (signature.length !== expectedSig.length) return false;
      const bufA = Buffer.from(signature, 'hex');
      const bufB = Buffer.from(expectedSig, 'hex');
      if (bufA.length !== bufB.length) return false;
      if (!crypto.timingSafeEqual(bufA, bufB)) return false;
    } catch {
      return false;
    }

    // Revocation check (epoch must match current)
    if (parseInt(epochStr, 10) !== this.getSessionEpoch()) return false;

    // Expiry check
    const issuedAt = parseInt(issuedAtStr, 10);
    if (!Number.isFinite(issuedAt)) return false;
    if (Date.now() - issuedAt > this.getSessionTtlMs()) return false;

    return true;
  }

  // ---- Device enrollment & authentication (C1) ----

  public verifyEnrollmentSecret(secret: string): boolean {
    if (!secret || typeof secret !== 'string') return false;
    const expected = this.getSetting('device_enrollment_secret');
    if (!expected) return false;
    try {
      const bufA = Buffer.from(secret);
      const bufB = Buffer.from(expected);
      if (bufA.length !== bufB.length) return false;
      return crypto.timingSafeEqual(bufA, bufB);
    } catch {
      return false;
    }
  }

  /** Long-lived token bound to a specific deviceId, signed with the server secret. */
  public createDeviceToken(deviceId: string): string {
    const secret = this.requireSecret('session_secret');
    const payload = `${deviceId}.${Date.now()}.${crypto.randomBytes(12).toString('hex')}`;
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return `${Buffer.from(payload).toString('base64url')}.${signature}`;
  }

  public verifyDeviceToken(deviceId: string, token: string): boolean {
    if (!deviceId || !token || typeof token !== 'string') return false;
    const idx = token.lastIndexOf('.');
    if (idx <= 0) return false;
    const payloadB64 = token.slice(0, idx);
    const signature = token.slice(idx + 1);

    let payload: string;
    try {
      payload = Buffer.from(payloadB64, 'base64url').toString('utf-8');
    } catch {
      return false;
    }

    let secret: string;
    try {
      secret = this.requireSecret('session_secret');
    } catch {
      return false;
    }

    try {
      const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      if (signature.length !== expectedSig.length) return false;
      const bufA = Buffer.from(signature, 'hex');
      const bufB = Buffer.from(expectedSig, 'hex');
      if (bufA.length !== bufB.length) return false;
      if (!crypto.timingSafeEqual(bufA, bufB)) return false;
    } catch {
      return false;
    }

    // The token must be bound to this exact deviceId.
    const boundDevice = payload.split('.')[0];
    return boundDevice === deviceId;
  }

  // ---- Short-lived, single-use WebSocket tickets (H3) ----
  private wsTickets: Map<string, number> = new Map();
  private static readonly WS_TICKET_TTL_MS = 30_000;

  public createWsTicket(): string {
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.wsTickets.set(ticket, Date.now() + WatchtowerStore.WS_TICKET_TTL_MS);
    if (this.wsTickets.size > 100) {
      const now = Date.now();
      for (const [t, exp] of this.wsTickets) {
        if (exp < now) this.wsTickets.delete(t);
      }
    }
    return ticket;
  }

  public consumeWsTicket(ticket: string): boolean {
    if (!ticket || typeof ticket !== 'string') return false;
    const exp = this.wsTickets.get(ticket);
    if (exp === undefined) return false;
    this.wsTickets.delete(ticket); // single use
    return exp >= Date.now();
  }

  public close(): void {
    this.db.close();
  }
}

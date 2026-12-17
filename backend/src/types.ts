export type AppCategory = 
  | 'Games' 
  | 'Browsers' 
  | 'Social' 
  | 'Media' 
  | 'Education' 
  | 'Productivity' 
  | 'System' 
  | 'Other';

/**
 * The operating system family a device runs. A device that reports none is
 * Windows (installed Windows clients predate this field).
 */
export type Platform = 'windows' | 'macos';

export interface AppRule {
  // The app identifier, matched lowercased and exact: the executable name on
  // Windows (e.g. "RobloxPlayerBeta.exe"), the bundle identifier on macOS
  // (e.g. "com.roblox.RobloxPlayer"). The field name predates macOS support.
  executableName: string;
  displayName: string;
  category: AppCategory;
  dailyLimitSeconds?: number; // custom override for this specific app
  isBlockedAlways?: boolean;
}

export interface CategoryLimit {
  category: AppCategory;
  dailyLimitSeconds: number; // e.g. 7200 for 2 hours
  weekendOnly?: boolean; // blocked Mon-Fri (device-local); dailyLimitSeconds still applies on weekends
}

export interface BedtimeWindow {
  startHour: number; // 0-23, e.g. 21 (9 PM)
  startMinute: number; // 0-59
  endHour: number; // 0-23, e.g. 7 (7 AM)
  endMinute: number;
}

export interface BedtimeSchedule extends BedtimeWindow {
  enabled: boolean;
  // Optional per-weekday curfew (7 entries, 0=Sunday, device-local); null = use
  // the default window above. Each entry is the curfew that STARTS on that day,
  // so Friday's 22:00-08:00 covers Friday evening and Saturday morning.
  byWeekday?: (BedtimeWindow | null)[] | null;
}

export interface ChildPolicy {
  dailyGlobalLimitSeconds: number; // Default max total screen time across all apps (e.g. 14400 for 4 hours)
  dailyLimitsByWeekday?: (number | null)[] | null; // Optional per-weekday limits (7 entries, 0=Sunday); null = use default
  warningThresholdSeconds: number; // 300 for 5 minutes
  emergencyLock: boolean; // Parent toggles instant lock for all of the child's devices
  bonusSecondsToday: number; // Today-only adjustment (may be negative); resets daily, never changes the base limit
  bonusDate?: string; // child-local YYYY-MM-DD that bonusSecondsToday belongs to; any other day reads as 0
  bedtime: BedtimeSchedule;
  categoryLimits: CategoryLimit[];
  appRules: AppRule[];
}

export interface Child extends ChildPolicy {
  id: string;
  name: string;
  timeZone: string; // IANA name (e.g. "America/Los_Angeles") or fixed offset ("UTC", "UTC+08:00")
  // True when the time zone has not been explicitly chosen by the parent or
  // inferred from a device yet; cleared on first device offset or parent edit.
  timeZoneAuto?: boolean;
}

export interface DeviceRecord {
  deviceId: string;
  childId: string | null; // null when unlinked
  manualLock: boolean; // Per-device manual lock (independent of the child's emergencyLock)
  platform: Platform; // Device-reported OS family; server-owned
  appDisplayNames?: Record<string, string>; // Lowercased app identifier -> display name; server-owned
  lastUtcOffsetMinutes?: number; // Last reported device offset from UTC in minutes
}

/**
 * Wire-level policy snapshot pushed to clients in SYNC_POLICY and used for
 * legacy database migration. Policies now live on Child, while platform and
 * appDisplayNames live on DeviceRecord.
 */
export interface DevicePolicy extends ChildPolicy {
  deviceId: string;
  // Device-reported platform. Optional in the type because policies stored
  // before macOS support lack it; the store fills in 'windows' on load and
  // on creation, so policies it returns always carry it. Server-owned: the
  // dashboard cannot change it.
  platform?: Platform;
  // Lowercased app identifier -> display name, learned from heartbeats so the
  // dashboard can label bundle identifiers readably. Display only, never
  // matched by rules. Server-owned and capped (see store).
  appDisplayNames?: Record<string, string>;
}

export interface ActiveSession {
  deviceId: string;
  currentApp: string; // app identifier, e.g. "chrome.exe" or "com.google.Chrome"
  appDisplayName?: string; // display name the client reported for currentApp (macOS)
  windowTitle: string;
  category: AppCategory;
  isIdle: boolean;
  idleSeconds: number;
  lastHeartbeat: string; // ISO string
  connected: boolean;
  utcOffsetMinutes?: number; // last reported device offset from UTC in minutes
  autoUpdate?: boolean; // last reported self-update state
  clientVersion?: string; // last reported client build version (e.g. "0.1.0")
  binaryHash?: string; // SHA-256 of the running client binary
  isLatest?: boolean | null; // whether binaryHash matches the latest release (null = unknown)
}

export interface UsageSummary {
  date: string; // YYYY-MM-DD
  totalActiveSeconds: number;
  categorySeconds: Record<AppCategory, number>;
  appSeconds: Record<string, number>; // lowercased app identifier -> seconds
}

export interface DailyUsageSummary extends UsageSummary {
  deviceId: string;
}

export interface ChildDailyUsageSummary extends UsageSummary {
  childId: string;
}

export interface DeviceSummary {
  deviceId: string;
  childId: string | null;
  manualLock: boolean;
  platform: Platform;
  appDisplayNames?: Record<string, string>;
  session?: ActiveSession;
  usageToday: DailyUsageSummary;
}

export interface ChildSummary {
  child: Child;
  usageToday: ChildDailyUsageSummary;
  devices: DeviceSummary[];
}

export interface ClientHeartbeatPayload {
  deviceId: string;
  hostname: string;
  currentApp: string; // app identifier
  windowTitle: string;
  isIdle: boolean;
  idleSeconds: number;
  elapsedActiveDeltaSeconds: number; // seconds spent in foreground since last heartbeat
  utcOffsetMinutes?: number; // device's offset from UTC in minutes (e.g. +480 for UTC+8)
  autoUpdate?: boolean; // whether the client has self-update enabled
  clientVersion?: string; // client build version (e.g. "0.1.0")
  binaryHash?: string; // SHA-256 of the running client binary
  platform?: Platform; // validated platform from the heartbeat; absent = no information
  appDisplayName?: string; // display name of currentApp (macOS clients); display only
  offlineReport?: unknown; // validated as hostile input by the store
}

export interface OfflineCurfewWindow {
  from: number;
  until: number;
}

export interface OfflineDayAllowance {
  from: number;
  until: number;
  remainingSeconds: number | null;
}

export type OfflineLockReason = 'EMERGENCY_LOCK' | 'MANUAL_LOCK';

export interface OfflinePolicy {
  generatedAt: number;
  expiresAt: number;
  locked: OfflineLockReason | null;
  curfews: OfflineCurfewWindow[];
  days: OfflineDayAllowance[];
}

export interface OfflineReportDay {
  at: number;
  seconds: number;
}

export interface OfflineReport {
  id: string;
  days: OfflineReportDay[];
}

export interface TelemetryEvent {
  id: string;
  deviceId: string;
  timestamp: string;
  type: 'YOUTUBE' | 'IM_MESSAGE';
  app: string;
  titleOrText: string;
  details?: Record<string, unknown>;
}

export type ServerCommandAction = 
  | 'SYNC_POLICY'
  | 'GRANT_TIME'
  | 'LOCK_NOW'
  | 'UNLOCK'
  | 'KILL_APP'
  | 'SHOW_WARNING';

export interface ServerCommand {
  action: ServerCommandAction;
  targetApp?: string;
  extraSeconds?: number;
  message?: string;
  policy?: DevicePolicy;
}

export interface EnforcementDecision {
  shouldKillApp: boolean;
  shouldLogoffUser: boolean;
  shouldWarn: boolean;
  warningMessage?: string;
  reason?: string;
  remainingAppSeconds?: number;
  remainingGlobalSeconds?: number;
}

export interface CurfewStatus {
  start: string; // "HH:MM"
  end: string; // "HH:MM"
  active: boolean;
  startsInDays: number;
}

export interface CategoryLimitStatus {
  category: AppCategory;
  limitSeconds: number | null;
  remainingSeconds: number | null;
  weekendOnly: boolean;
  blockedToday: boolean;
}

export interface ScreenTimeStatus {
  linked: boolean;
  lockReason: string | null;
  limitSeconds: number | null;
  remainingSeconds: number | null;
  curfew: CurfewStatus | null;
  categories: CategoryLimitStatus[];
}

export interface AppActivityLog {
  id: string;
  deviceId: string;
  app: string;
  windowTitle: string;
  category: AppCategory;
  timestamp: string; // ISO 8601 (start time)
  endTime?: string; // ISO 8601 (end time of contiguous block)
  date: string; // YYYY-MM-DD
  hour: number; // 0..23
  durationSeconds: number;
}

export interface HourlyUsageSummary {
  hour: number; // 0..23
  totalSeconds: number;
  categorySeconds: Partial<Record<AppCategory, number>>;
  appSeconds: Record<string, number>;
}


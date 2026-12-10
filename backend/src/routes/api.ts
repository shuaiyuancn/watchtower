import { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { WatchtowerStore } from '../ledger/store.js';
import { WebSocketHub } from '../ws/hub.js';
import { DevicePolicy } from '../types.js';
import { notifySlack } from '../notify/slack.js';
import { normalizeBedtimeByWeekday } from '../ledger/rules.js';
import {
  parseMacUser,
  parseEnrollKey,
  sanitizeHost,
  macErrorScript,
  macInstallScript,
  macUninstallWrapperScript,
  MAC_REMOVAL_SCRIPT
} from './macos-scripts.js';

// Rate limiting: exponential backoff plus a hard lockout after repeated failures.
const BASE_COOLDOWN_MS = 5000;      // cooldown after the first failure
const MAX_COOLDOWN_MS = 15 * 60 * 1000; // cap backoff at 15 minutes
const HARD_LOCKOUT_THRESHOLD = 10;  // failures before an extended lockout
const HARD_LOCKOUT_MS = 30 * 60 * 1000; // 30-minute lockout once threshold is hit
const ATTEMPT_WINDOW_MS = 60 * 60 * 1000; // forget failures older than 1h

interface AttemptRecord {
  count: number;
  lastFailedAt: number;
  lockedUntil: number;
}

const attemptsByIp = new Map<string, AttemptRecord>();

export function clearAllAuthRateLimits(): void {
  attemptsByIp.clear();
}

// Key rate limiting on the hop appended by our own trusted proxy, not the
// client-controlled left-most X-Forwarded-For entry (H1). req.ips is
// [socketPeer, ...XFF right-to-left], so index TRUST_PROXY_HOPS (default 1) is
// the address the nearest trusted proxy reported — which an attacker cannot
// forge by prepending fake entries. Falls back to the socket when no proxy.
function getClientIp(req: FastifyRequest): string {
  const rawHops = parseInt(process.env.TRUST_PROXY_HOPS || '1', 10);
  const hops = Number.isFinite(rawHops) && rawHops >= 0 ? rawHops : 1;
  const ips = req.ips;
  if (Array.isArray(ips) && ips.length > 0) {
    const idx = Math.min(hops, ips.length - 1);
    return ips[idx] || 'unknown-client';
  }
  return req.ip || req.socket.remoteAddress || 'unknown-client';
}

function cooldownFor(count: number): number {
  // 5s, 10s, 20s, 40s ... capped.
  const ms = BASE_COOLDOWN_MS * Math.pow(2, Math.max(0, count - 1));
  return Math.min(ms, MAX_COOLDOWN_MS);
}

function checkAuthRateLimit(ip: string): { allowed: boolean; retryAfter: number } {
  const rec = attemptsByIp.get(ip);
  if (!rec) return { allowed: true, retryAfter: 0 };

  // Expire stale records so honest users aren't punished forever.
  if (Date.now() - rec.lastFailedAt > ATTEMPT_WINDOW_MS) {
    attemptsByIp.delete(ip);
    return { allowed: true, retryAfter: 0 };
  }

  const now = Date.now();
  if (rec.lockedUntil > now) {
    return { allowed: false, retryAfter: Math.ceil((rec.lockedUntil - now) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

function recordFailedAttempt(ip: string): number {
  const now = Date.now();
  const existing = attemptsByIp.get(ip);
  const count = existing && now - existing.lastFailedAt <= ATTEMPT_WINDOW_MS ? existing.count + 1 : 1;
  const cooldown = count >= HARD_LOCKOUT_THRESHOLD ? HARD_LOCKOUT_MS : cooldownFor(count);
  attemptsByIp.set(ip, { count, lastFailedAt: now, lockedUntil: now + cooldown });
  if (count === HARD_LOCKOUT_THRESHOLD) {
    notifySlack(`🔒 Watchtower auth lockout: ${count} failed attempts from ${ip} — locked for ${Math.ceil(cooldown / 60000)} min.`);
  }
  return Math.ceil(cooldown / 1000);
}

function clearRateLimit(ip: string): void {
  attemptsByIp.delete(ip);
}

export function registerApiRoutes(
  server: FastifyInstance,
  store: WatchtowerStore,
  wsHub: WebSocketHub
): void {
  // Tokens are only accepted in headers — never query strings, which leak into
  // access logs, proxies and browser history (H3).
  function extractToken(req: FastifyRequest): string {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.substring(7).trim();
    }
    if (req.headers['x-auth-token']) {
      return String(req.headers['x-auth-token']).trim();
    }
    return '';
  }

  // Hook to protect /api/devices/* routes. Device enrollment is exempt: it
  // authenticates with the enrollment secret, not a dashboard session token.
  // Match on the route pattern the router chose, never on the raw URL: the raw
  // URL is still percent-encoded, so "/api/%64evices" would slip past a string
  // check while the router still serves it as "/api/devices".
  server.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    const route = req.routeOptions.url || '';
    if (route.startsWith('/api/devices') && route !== '/api/devices/enroll') {
      const token = extractToken(req);
      if (!token || !store.verifySessionToken(token)) {
        return reply.code(401).send({ error: 'Unauthorized. Please unlock the dashboard with your password.' });
      }
    }
  });

  // Health check
  server.get('/api/health', async () => {
    return { status: 'ok', timestamp: new Date().toISOString(), app: 'watchtower' };
  });

  // Dashboard Authentication Endpoints
  server.post<{ Body: { password: string } }>('/api/auth/login', async (req, reply) => {
    const ip = getClientIp(req);
    const rateCheck = checkAuthRateLimit(ip);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', rateCheck.retryAfter);
      return reply.code(429).send({
        success: false,
        error: `Too many password attempts. Please wait ${rateCheck.retryAfter}s before retrying.`,
        retryAfter: rateCheck.retryAfter
      });
    }

    const { password } = req.body || {};
    if (!password && password !== '') {
      return reply.code(400).send({ success: false, error: 'Password is required' });
    }

    const isValid = store.verifyPassword(password);
    if (!isValid) {
      const retryAfter = recordFailedAttempt(ip);
      notifySlack(`⚠️ Failed Watchtower dashboard login from ${ip}.`);
      reply.header('Retry-After', retryAfter);
      return reply.code(401).send({
        success: false,
        error: `Incorrect password. Please wait ${retryAfter}s before retrying.`,
        retryAfter
      });
    }

    clearRateLimit(ip);
    notifySlack(`✅ Watchtower dashboard login from ${ip}.`);
    const token = store.createSessionToken();
    return { success: true, token };
  });

  server.get('/api/auth/status', async (req) => {
    const token = extractToken(req);
    const authenticated = Boolean(token && store.verifySessionToken(token));
    return { authenticated };
  });

  // Logout: revoke every existing session token (H2).
  server.post('/api/auth/logout', async (req, reply) => {
    const token = extractToken(req);
    if (!token || !store.verifySessionToken(token)) {
      return reply.code(401).send({ success: false, error: 'Unauthorized' });
    }
    store.revokeAllSessions();
    return { success: true };
  });

  // Exchange a valid session token for a short-lived, single-use WS ticket (H3).
  server.post('/api/auth/ws-ticket', async (req, reply) => {
    const token = extractToken(req);
    if (!token || !store.verifySessionToken(token)) {
      return reply.code(401).send({ success: false, error: 'Unauthorized' });
    }
    return { success: true, ticket: store.createWsTicket() };
  });

  server.post<{ Body: { currentPassword: string; newPassword: string } }>('/api/auth/change-password', async (req, reply) => {
    const ip = getClientIp(req);
    const rateCheck = checkAuthRateLimit(ip);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', rateCheck.retryAfter);
      return reply.code(429).send({
        success: false,
        error: `Too many password attempts. Please wait ${rateCheck.retryAfter}s before retrying.`,
        retryAfter: rateCheck.retryAfter
      });
    }

    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return reply.code(400).send({ success: false, error: 'Current password and new password are required' });
    }

    if (!store.verifyPassword(currentPassword)) {
      const retryAfter = recordFailedAttempt(ip);
      reply.header('Retry-After', retryAfter);
      return reply.code(401).send({
        success: false,
        error: `Current password is incorrect. Please wait ${retryAfter}s before retrying.`,
        retryAfter
      });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      return reply.code(400).send({ success: false, error: 'New password must be at least 8 characters' });
    }

    clearRateLimit(ip);
    store.setPassword(newPassword);
    // Invalidate all existing sessions, then issue a fresh token for this client.
    store.revokeAllSessions();
    notifySlack(`🔧 Watchtower dashboard password changed from ${ip}. All sessions were logged out.`);
    const newToken = store.createSessionToken();
    return { success: true, token: newToken, message: 'Password successfully updated' };
  });

  // Get all registered devices & summaries
  server.get('/api/devices', async () => {
    return { devices: store.getAllDevices() };
  });

  // Permanently remove a device and all its data.
  server.delete<{ Params: { id: string } }>('/api/devices/:id', async (req) => {
    wsHub.disconnectClient(req.params.id);
    store.deleteDevice(req.params.id);
    notifySlack(`🗑️ Watchtower device removed from dashboard: *${req.params.id}*.`);
    return { success: true, deviceId: req.params.id };
  });

  // Get specific device policy
  server.get<{ Params: { id: string } }>('/api/devices/:id/policy', async (req) => {
    const policy = store.getPolicy(req.params.id);
    return { policy };
  });

  // Update device policy (quotas / bedtime). Authenticated by session token.
  server.post<{ Params: { id: string }; Body: Partial<DevicePolicy> }>('/api/devices/:id/policy', async (req, reply) => {
    const existing = store.getPolicy(req.params.id);
    const updated: DevicePolicy = {
      ...existing,
      ...(req.body || {}),
      deviceId: req.params.id,
      // Reported by the device, not set by the dashboard.
      platform: existing.platform,
      appDisplayNames: existing.appDisplayNames
    };

    // Per-weekday curfews come from the client as free-form JSON: keep only
    // well-formed windows, and drop the list entirely if it is not 7 entries.
    if (updated.bedtime && updated.bedtime.byWeekday !== undefined) {
      updated.bedtime = {
        ...updated.bedtime,
        byWeekday: normalizeBedtimeByWeekday(updated.bedtime.byWeekday)
      };
    }

    store.updatePolicy(updated);
    wsHub.broadcastPolicyUpdate(updated);

    const limitMin = Math.round((updated.dailyGlobalLimitSeconds || 0) / 60);
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const customDays = (updated.bedtime?.byWeekday || [])
      .map((w, i) => (w ? dayNames[i] : null))
      .filter(Boolean);
    const bedtime = updated.bedtime?.enabled
      ? `, bedtime ${String(updated.bedtime.startHour).padStart(2, '0')}:${String(updated.bedtime.startMinute).padStart(2, '0')}–${String(updated.bedtime.endHour).padStart(2, '0')}:${String(updated.bedtime.endMinute).padStart(2, '0')}${customDays.length ? `, custom on ${customDays.join('/')}` : ''}`
      : '';
    notifySlack(`⚙️ Watchtower quotas updated for *${req.params.id}* (daily limit ${limitMin}m${bedtime}).`);

    return { success: true, policy: updated };
  });

  // Add or remove screen time for TODAY ONLY (extraMinutes may be negative).
  // Adjusts today's bonus; never changes the configured base limit. No password.
  server.post<{ Params: { id: string }; Body: { extraMinutes: number } }>('/api/devices/:id/grant-time', async (req, reply) => {
    const { extraMinutes } = req.body;
    if (typeof extraMinutes !== 'number' || !Number.isFinite(extraMinutes) || extraMinutes === 0) {
      return reply.code(400).send({ error: 'extraMinutes must be a non-zero number' });
    }
    if (Math.abs(extraMinutes) > 1440) {
      return reply.code(400).send({ error: 'extraMinutes magnitude cannot exceed 1440 (24h)' });
    }

    const extraSeconds = Math.round(extraMinutes * 60);
    const policy = store.adjustTime(req.params.id, extraSeconds);

    // Only push a client toast/credit when adding time.
    if (extraMinutes > 0) {
      wsHub.sendCommandToClient(req.params.id, {
        action: 'GRANT_TIME',
        extraSeconds,
        message: `Parent granted you +${extraMinutes} extra minutes of screen time!`
      });
    }

    wsHub.broadcastPolicyUpdate(policy);
    const bonusMin = Math.round((policy.bonusSecondsToday || 0) / 60);
    notifySlack(
      extraMinutes > 0
        ? `➕ Watchtower added +${extraMinutes}m to *${req.params.id}* today (today's adjustment: ${bonusMin >= 0 ? '+' : ''}${bonusMin}m).`
        : `➖ Watchtower removed ${Math.abs(extraMinutes)}m from *${req.params.id}* today (today's adjustment: ${bonusMin >= 0 ? '+' : ''}${bonusMin}m).`
    );

    return { success: true, bonusSecondsToday: policy.bonusSecondsToday };
  });

  // Toggle emergency lock
  server.post<{ Params: { id: string }; Body: { locked: boolean } }>('/api/devices/:id/emergency-lock', async (req, reply) => {
    const { locked } = req.body;
    const policy = store.setEmergencyLock(req.params.id, Boolean(locked));

    wsHub.sendCommandToClient(req.params.id, {
      action: locked ? 'LOCK_NOW' : 'UNLOCK',
      message: locked ? 'Screen time has been locked by your parent.' : 'Screen time unlocked.'
    });

    wsHub.broadcastPolicyUpdate(policy);
    notifySlack(`${locked ? '🔒' : '🔓'} Watchtower emergency lock ${locked ? 'ENABLED' : 'disabled'} for *${req.params.id}*.`);

    return { success: true, emergencyLock: policy.emergencyLock };
  });

  // Kill specific app remotely
  server.post<{ Params: { id: string }; Body: { executableName: string } }>('/api/devices/:id/kill-app', async (req, reply) => {
    const { executableName } = req.body;
    if (typeof executableName !== 'string' || !executableName.trim() || executableName.length > 260) {
      return reply.code(400).send({ error: 'executableName must be a non-empty string (max 260 chars)' });
    }

    const sent = wsHub.sendCommandToClient(req.params.id, {
      action: 'KILL_APP',
      targetApp: executableName,
      message: `${executableName} closed by parent command.`
    });
    notifySlack(`🗡️ Watchtower kill-app *${executableName}* sent to *${req.params.id}* (${sent ? 'delivered' : 'device offline'}).`);

    return { success: sent };
  });

  // Reassign an app's category (persisted on the policy; re-labels history)
  server.post<{ Params: { id: string }; Body: { app: string; category: string } }>('/api/devices/:id/app-category', async (req, reply) => {
    const { app, category } = req.body || {};
    if (typeof app !== 'string' || !app.trim() || app.length > 260) {
      return reply.code(400).send({ error: 'app must be a non-empty string (max 260 chars)' });
    }
    if (typeof category !== 'string' || !WatchtowerStore.isValidCategory(category)) {
      return reply.code(400).send({ error: 'category must be one of the valid app categories' });
    }

    const policy = store.reassignAppCategory(req.params.id, app, category);
    wsHub.broadcastPolicyUpdate(policy);
    notifySlack(`🏷️ Watchtower category for *${app}* set to *${category}* on *${req.params.id}*.`);

    return { success: true, app, category };
  });

  // Get telemetry history (YouTube & IM)
  server.get<{ Params: { id: string }; Querystring: { limit?: string; type?: string; date?: string } }>('/api/devices/:id/telemetry', async (req) => {
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 100;
    const date = req.query.date;
    const type = req.query.type;
    const logs = store.getTelemetry(req.params.id, limit, date, type);
    return { telemetry: logs };
  });

  // Get chronological app activity timeline for a date
  server.get<{ Params: { id: string }; Querystring: { date?: string; limit?: string; hour?: string } }>('/api/devices/:id/timeline', async (req) => {
    const date = req.query.date || new Date().toISOString().split('T')[0];
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 1000;
    const hour = req.query.hour !== undefined ? parseInt(req.query.hour, 10) : undefined;
    const parsedHour = hour !== undefined && !isNaN(hour) ? hour : undefined;
    const timeline = store.getTimeline(req.params.id, date, limit, parsedHour);
    return { timeline, date, hour: parsedHour };
  });

  // Get 24-hour distribution breakdown for a date
  server.get<{ Params: { id: string }; Querystring: { date?: string } }>('/api/devices/:id/hourly', async (req) => {
    const date = req.query.date || new Date().toISOString().split('T')[0];
    const hourly = store.getHourlyBreakdown(req.params.id, date);
    return { hourly, date };
  });

  // Get multi-day historical usage summaries
  server.get<{ Params: { id: string }; Querystring: { days?: string } }>('/api/devices/:id/history', async (req) => {
    const days = req.query.days ? parseInt(req.query.days, 10) : 14;
    const history = store.getDailyHistory(req.params.id, days);
    return { history };
  });

  // Device enrollment: exchange the deployment enrollment secret for a
  // long-lived, device-bound token (C1). Rate-limited like the auth endpoints.
  server.post<{ Body: { deviceId?: string; enrollmentSecret?: string } }>('/api/devices/enroll', async (req, reply) => {
    const ip = getClientIp(req);
    const rateCheck = checkAuthRateLimit(ip);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', rateCheck.retryAfter);
      return reply.code(429).send({ success: false, error: 'Too many attempts', retryAfter: rateCheck.retryAfter });
    }

    const deviceId = (req.body?.deviceId || '').trim();
    const enrollmentSecret = req.body?.enrollmentSecret || '';
    if (!deviceId || deviceId.length > 128) {
      return reply.code(400).send({ success: false, error: 'deviceId is required (max 128 chars)' });
    }
    if (!store.verifyEnrollmentSecret(enrollmentSecret)) {
      const retryAfter = recordFailedAttempt(ip);
      reply.header('Retry-After', retryAfter);
      return reply.code(401).send({ success: false, error: 'Invalid enrollment secret', retryAfter });
    }

    clearRateLimit(ip);
    const token = store.createDeviceToken(deviceId);
    return { success: true, token };
  });

  // Dynamic 1-line PowerShell installer generator
  server.get<{ Querystring: { key?: string; user?: string } }>('/api/install.ps1', async (req, reply) => {
    const host = req.headers.host || '127.0.0.1:4000';
    const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws';
    const httpProtocol = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const wsUrl = `${protocol}://${host}/ws/client`;
    const httpBase = `${httpProtocol}://${host}`;
    // The parent supplies the enrollment secret as ?key=... ; we only echo back
    // what the caller provided (never the server's stored secret).
    const enrollKey = (req.query?.key || '').replace(/[`"$]/g, '');
    const downloadUrl = 'https://github.com/shuaiyuancn/watchtower/releases/latest/download/watchtower.exe';
    // Optional ?user=<windows account>: an administrator installs the client for
    // another (standard) account. Only letters, digits and a few name-safe
    // characters survive, so the value cannot break out of the PowerShell string.
    const targetUser = (req.query?.user || '').replace(/[^\p{L}\p{N} ._\-\\@]/gu, '').slice(0, 64).trim();

    const script = `# Watchtower 1-Click Client Installer
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$TargetUser = "${targetUser}"
$TargetSid = $null
$IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Hardened mode (?user=<account>): an administrator installs for another account.
if ($TargetUser) {
    if (-not $IsAdmin) {
        Write-Host "❌ Installing for another account (?user=) needs an elevated PowerShell (Run as administrator)." -ForegroundColor Red
        return
    }
    try {
        $TargetSid = (New-Object Security.Principal.NTAccount($TargetUser)).Translate([Security.Principal.SecurityIdentifier])
    } catch { $TargetSid = $null }
    if (-not $TargetSid) {
        Write-Host "❌ Windows account '$TargetUser' was not found on this PC." -ForegroundColor Red
        return
    }
}

$InstallDir = "$env:LOCALAPPDATA\\Watchtower"
if ($IsAdmin) {
    $InstallDir = "C:\\ProgramData\\Watchtower"
}
$BinaryPath = "$InstallDir\\watchtower.exe"
$ConfigPath = "$InstallDir\\config.json"
$UpdaterPath = "$InstallDir\\update.ps1"
$WatchdogPath = "$InstallDir\\watchdog.ps1"
$ServiceName = "WindowsDiagnosticsHost"
$TaskName = "SystemDiagnosticsHostTask"
$WatchdogTaskName = "SystemDiagnosticsWatchdog"
$UpdateTaskName = "SystemDiagnosticsUpdateTask"
$DownloadUrl = "${downloadUrl}"

Write-Host "🛡️ Installing Project Watchtower Screen Time Client..." -ForegroundColor Cyan

# 1. Ensure target directory exists
if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

# Hardened mode: only SYSTEM and Administrators may change the install folder;
# the monitored account can read and run it, nothing more.
if ($TargetSid) {
    icacls.exe $InstallDir /setowner "*S-1-5-32-544" /T /C | Out-Null
    icacls.exe $InstallDir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*$($TargetSid.Value):(OI)(CI)RX" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        # Never register the SYSTEM updater against a folder the monitored account could write to.
        Write-Host "❌ Could not restrict permissions on $InstallDir. Nothing was installed." -ForegroundColor Red
        return
    }
}

# 2. Stop any existing running processes/services to release file locks
Stop-Process -Name "watchtower" -Force -ErrorAction SilentlyContinue
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    sc.exe delete $ServiceName | Out-Null
}
Start-Sleep -Milliseconds 500

# Clean up alternative installation directory and legacy tasks to avoid duplicate instances
$otherDir = "C:\\ProgramData\\Watchtower"
if ($InstallDir -eq "C:\\ProgramData\\Watchtower") {
    $otherDir = "$env:LOCALAPPDATA\\Watchtower"
}
if (Test-Path $otherDir) {
    Remove-Item -Path $otherDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Hardened mode: also remove an earlier per-user install from the target account's profile
if ($TargetSid) {
    $profilePath = (Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\$($TargetSid.Value)").ProfileImagePath
    if ($profilePath -and (Test-Path "$profilePath\\AppData\\Local\\Watchtower")) {
        Remove-Item -Path "$profilePath\\AppData\\Local\\Watchtower" -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Clean up startup registry run keys to avoid dual-launch with Scheduled Tasks
Remove-ItemProperty -Path "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "WindowsDiagnosticsHost" -ErrorAction SilentlyContinue
Remove-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "WindowsDiagnosticsHost" -ErrorAction SilentlyContinue

# Clean up any legacy or watchdog tasks. Stop the watchdog first so its running loop
# cannot relaunch the client (and lock the binary) while we download and swap it.
Stop-ScheduledTask -TaskName "SystemDiagnosticsWatchdog" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SystemDiagnosticsWatchdog" -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "Microsoft\\Windows\\SystemDiagnosticsWatchdog" -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "Microsoft\\Windows\\SystemDiagnosticsHostTask" -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SystemDiagnosticsHostTask" -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SystemDiagnosticsUpdateTask" -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /delete /tn "Microsoft\\Windows\\SystemDiagnosticsHostTask" /f 2>$null | Out-Null
schtasks.exe /delete /tn "SystemDiagnosticsHostTask" /f 2>$null | Out-Null

# 3. Download watchtower.exe from GitHub Releases
Write-Host "📥 Downloading latest watchtower.exe from GitHub..." -ForegroundColor Yellow
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $BinaryPath -UseBasicParsing
    Write-Host " Download complete: $BinaryPath" -ForegroundColor Green
} catch {
    Write-Warning "Could not download binary directly from GitHub ($($_.Exception.Message))."
    if (-not (Test-Path $BinaryPath)) {
        Write-Error "Please ensure $BinaryPath exists before starting."
        exit 1
    }
}

# 4. Enroll this device to obtain a device-bound auth token (C1)
$EnrollKey = "${enrollKey}"
$AuthToken = ""
if ($EnrollKey) {
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
        $enrollBody = @{ deviceId = $env:COMPUTERNAME; enrollmentSecret = $EnrollKey } | ConvertTo-Json
        $enrollRes = Invoke-RestMethod -Uri "${httpBase}/api/devices/enroll" -Method Post -Body $enrollBody -ContentType "application/json" -ErrorAction Stop
        if ($enrollRes -and $enrollRes.success -and $enrollRes.token) {
            $AuthToken = $enrollRes.token
            Write-Host " Device enrolled successfully." -ForegroundColor Green
        }
    } catch {
        Write-Warning "Device enrollment failed ($($_.Exception.Message)). If REQUIRE_DEVICE_AUTH is enabled on the server, the client will not be able to connect."
    }
} else {
    Write-Warning "No enrollment key provided (?key=...). If REQUIRE_DEVICE_AUTH is enabled on the server, this client will be rejected."
}

# 5. Save device configuration
$Config = @{
    server_url = "${wsUrl}"
    device_id = $env:COMPUTERNAME
    auth_token = $AuthToken
    heartbeat_interval_secs = 3
} | ConvertTo-Json -Depth 5

Set-Content -Path $ConfigPath -Value $Config -Force
Write-Host " Configuration saved: Connected to ${wsUrl}" -ForegroundColor Green

# 5. Configure Windows Scheduled Task (Runs at user logon with battery/restart resilience)
try {
    $taskAction = New-ScheduledTaskAction -Execute $BinaryPath -Argument "--config \`"$ConfigPath\`""
    $taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    if ($TargetSid) {
        # Admin-owned task that runs in the target account's interactive session.
        $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $TargetUser
        $taskPrincipal = New-ScheduledTaskPrincipal -UserId $TargetUser -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName "SystemDiagnosticsHostTask" -Action $taskAction -Trigger $taskTrigger -Settings $taskSettings -Principal $taskPrincipal -Force -ErrorAction SilentlyContinue | Out-Null
    } else {
        $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        Register-ScheduledTask -TaskName "SystemDiagnosticsHostTask" -Action $taskAction -Trigger $taskTrigger -Settings $taskSettings -User $env:USERNAME -Force -ErrorAction SilentlyContinue | Out-Null
    }
} catch {}

if ($TargetSid) {
    # 5b. The monitored account cannot write to the install folder, so the client's
    #     built-in self-update cannot swap the binary. A SYSTEM task updates it instead.
    $UpdaterScript = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$exe = 'C:\\ProgramData\\Watchtower\\watchtower.exe'
$lock = 'C:\\ProgramData\\Watchtower\\update.lock'
$url = '${downloadUrl}'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $shaFile = "$exe.sha256"
    Invoke-WebRequest -Uri "$url.sha256" -OutFile $shaFile -UseBasicParsing
    $expected = ''
    foreach ($line in Get-Content $shaFile) {
        $token = (($line.Trim() -split '\\s+')[0]) -replace '^sha256:', ''
        if ($token -match '^[0-9a-fA-F]{64}$') { $expected = $token.ToLower(); break }
    }
    if (-not $expected) { return }
    if ((Get-FileHash $exe -Algorithm SHA256).Hash.ToLower() -eq $expected) { return }
    $new = "$exe.new"
    Invoke-WebRequest -Uri $url -OutFile $new -UseBasicParsing
    if ((Get-FileHash $new -Algorithm SHA256).Hash.ToLower() -ne $expected) {
        Remove-Item $new -Force
        return
    }
    # Tell the watchdog an update is in progress so it does not relaunch the client
    # mid-swap and lock the binary we are about to replace.
    New-Item -Path $lock -ItemType File -Force | Out-Null
    Stop-ScheduledTask -TaskName 'SystemDiagnosticsHostTask' -ErrorAction SilentlyContinue
    Stop-Process -Name 'watchtower' -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    # Restart the client even if the swap fails, so a failed update never leaves it stopped.
    try { Move-Item $new $exe -Force } catch {}
    Start-ScheduledTask -TaskName 'SystemDiagnosticsHostTask' -ErrorAction SilentlyContinue
} catch {} finally {
    Remove-Item $lock -Force -ErrorAction SilentlyContinue
}
'@
    Set-Content -Path $UpdaterPath -Value $UpdaterScript -Force
    try {
        $updAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"$UpdaterPath\`""
        # Check for a new release at startup and then every 30 minutes. In hardened
        # mode the client cannot overwrite its own binary (locked folder), so this
        # SYSTEM task is what actually applies updates on the child's PC.
        $updRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Days 3650)
        $updTriggers = @((New-ScheduledTaskTrigger -AtStartup), $updRepeat)
        $updPrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
        $updSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
        Register-ScheduledTask -TaskName $UpdateTaskName -Action $updAction -Trigger $updTriggers -Principal $updPrincipal -Settings $updSettings -Force -ErrorAction SilentlyContinue | Out-Null
    } catch {}

    # 5c. SYSTEM watchdog: keeps the client alive even when the monitored user kills it.
    #     The monitored account can End Task on watchtower.exe (it runs in their own
    #     session), but cannot stop or delete a SYSTEM-owned task. This loop notices the
    #     process is gone and relaunches it via the admin-owned user task within seconds.
    $WatchdogScript = @'
$ErrorActionPreference = 'SilentlyContinue'
$taskName = 'SystemDiagnosticsHostTask'
$lockFile = 'C:\\ProgramData\\Watchtower\\update.lock'
while ($true) {
    try {
        $running = Get-Process -Name 'watchtower' -ErrorAction SilentlyContinue
        if (-not $running) {
            # Hold off while a self-update is swapping the binary; ignore a stale lock.
            $updating = $false
            if (Test-Path $lockFile) {
                $age = (Get-Date) - (Get-Item $lockFile).LastWriteTime
                if ($age.TotalMinutes -lt 5) { $updating = $true }
            }
            if (-not $updating) {
                Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            }
        }
    } catch {}
    Start-Sleep -Seconds 5
}
'@
    Set-Content -Path $WatchdogPath -Value $WatchdogScript -Force
    try {
        $wdAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"$WatchdogPath\`""
        $wdTrigger = New-ScheduledTaskTrigger -AtStartup
        $wdPrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
        # No execution time limit: the watchdog is a long-running loop. Restart it if it ever dies.
        $wdSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
        Register-ScheduledTask -TaskName $WatchdogTaskName -Action $wdAction -Trigger $wdTrigger -Principal $wdPrincipal -Settings $wdSettings -Force -ErrorAction SilentlyContinue | Out-Null
        Start-ScheduledTask -TaskName $WatchdogTaskName -ErrorAction SilentlyContinue
    } catch {}

    # Files written above inherit the locked-down folder permissions.
    icacls.exe "$InstallDir\\*" /reset /T /C | Out-Null

    # 6. Start in the target account's session if they are signed in; otherwise it starts at their next logon.
    Start-ScheduledTask -TaskName "SystemDiagnosticsHostTask" -ErrorAction SilentlyContinue
    Write-Host " Watchtower Client installed for '$TargetUser'. It starts at their logon; only an administrator can change or remove it." -ForegroundColor Green
    return
}

# 6. Immediately launch the process in background for the current user session
Start-Sleep -Milliseconds 300
$proc = Get-Process -Name "watchtower" -ErrorAction SilentlyContinue
if (-not $proc) {
    Start-Process -FilePath $BinaryPath -ArgumentList @("--config", "$ConfigPath")
}

Write-Host " Watchtower Client successfully installed, running in background, and protected by Task Scheduler!" -ForegroundColor Green
`;
    reply.type('text/plain; charset=utf-8');
    return script;
  });

  // macOS installer (hardened only): run as root for a child's Standard account.
  //   curl -fsSL "<server>/api/install.sh?user=<short name>[&key=<secret>]" | sudo bash
  // Server URLs are derived like install.ps1's; every embedded value is reduced
  // to an allowlist first and placed inside single quotes in the bash.
  server.get<{ Querystring: { key?: string; user?: string } }>('/api/install.sh', async (req, reply) => {
    reply.type('text/plain; charset=utf-8');
    const user = parseMacUser(req.query?.user);
    if (user === '') {
      return reply.code(400).send(macErrorScript('user is required: add ?user=NAME to the URL, where NAME is the child account short name.'));
    }
    if (user === null) {
      return reply.code(400).send(macErrorScript('user must be a macOS short account name: letters, digits, dot, underscore or hyphen, not starting with a hyphen, at most 64 characters.'));
    }
    const enrollKey = parseEnrollKey(req.query?.key);
    if (enrollKey === null) {
      return reply.code(400).send(macErrorScript('key has characters an enrollment secret cannot contain.'));
    }
    const host = sanitizeHost(req.headers.host, '127.0.0.1:4000');
    const https = req.headers['x-forwarded-proto'] === 'https';
    return macInstallScript({
      user,
      enrollKey,
      wsUrl: `${https ? 'wss' : 'ws'}://${host}/ws/client`,
      httpBase: `${https ? 'https' : 'http'}://${host}`
    });
  });

  // macOS protected uninstaller wrapper; the removal script itself is only
  // returned by /api/uninstall/execute after the password checks out.
  server.get('/api/uninstall.sh', async (req, reply) => {
    const protocol = req.protocol === 'https' ? 'https' : 'http';
    const host = sanitizeHost(req.headers.host, 'localhost:4000');
    reply.type('text/plain; charset=utf-8');
    return macUninstallWrapperScript(`${protocol}://${host}`);
  });

  // Authenticated Uninstaller Payload Executor. Windows sends JSON
  // { password }. The macOS wrapper sends the password as a text/plain body
  // (it has no JSON encoder) with ?platform=macos. platform defaults to windows.
  server.post<{ Body: { password?: string; platform?: string } | string; Querystring: { platform?: string } }>('/api/uninstall/execute', async (req, reply) => {
    const ip = getClientIp(req);
    const rateCheck = checkAuthRateLimit(ip);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', rateCheck.retryAfter);
      return reply.code(429).send({
        success: false,
        error: `Too many password attempts. Please wait ${rateCheck.retryAfter}s before retrying.`,
        retryAfter: rateCheck.retryAfter
      });
    }

    const body = req.body;
    const password = typeof body === 'string' ? body : body?.password;
    const platformRaw = (typeof body === 'object' && body !== null ? body.platform : undefined) ?? req.query?.platform ?? 'windows';
    if (platformRaw !== 'windows' && platformRaw !== 'macos') {
      return reply.code(400).send({ success: false, error: "platform must be 'windows' or 'macos'" });
    }
    if (!password && password !== '') {
      return reply.code(400).send({ success: false, error: 'Password is required' });
    }

    const isValid = store.verifyPassword(password);
    if (!isValid) {
      const retryAfter = recordFailedAttempt(ip);
      notifySlack(`⚠️ Failed Watchtower uninstall authentication from ${ip}.`);
      reply.header('Retry-After', retryAfter);
      return reply.code(401).send({
        success: false,
        error: `Incorrect password. Please wait ${retryAfter}s before retrying.`,
        retryAfter
      });
    }

    clearRateLimit(ip);
    if (platformRaw === 'macos') {
      notifySlack(`🗑️ Watchtower uninstall payload issued to ${ip} (macOS).`);
      return { success: true, script: MAC_REMOVAL_SCRIPT };
    }
    notifySlack(`🗑️ Watchtower uninstall payload issued to ${ip}.`);

    const removalScript = `# Dynamic Watchtower Removal Payload
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$InstallDirs = @("$env:LOCALAPPDATA\\Watchtower", "C:\\ProgramData\\Watchtower")
$ServiceName = "WindowsDiagnosticsHost"
$TaskName = "SystemDiagnosticsHostTask"
$WatchdogTaskName = "SystemDiagnosticsWatchdog"

Write-Host "🛑 Executing Watchtower Client Uninstallation..." -ForegroundColor Yellow

# 1. Stop the SYSTEM watchdog first; otherwise its running loop would relaunch the
#    client the moment we kill it. Stop-ScheduledTask terminates the loop instance.
Stop-ScheduledTask -TaskName $WatchdogTaskName -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

# 2. Terminate running process
Stop-Process -Name "watchtower" -Force -ErrorAction SilentlyContinue

# 3. Remove scheduled tasks
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $WatchdogTaskName -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SystemDiagnosticsUpdateTask" -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /delete /tn $TaskName /f 2>$null | Out-Null
schtasks.exe /delete /tn $WatchdogTaskName /f 2>$null | Out-Null
schtasks.exe /delete /tn "Microsoft\\Windows\\SystemDiagnosticsHostTask" /f 2>$null | Out-Null
schtasks.exe /delete /tn "Microsoft\\Windows\\SystemDiagnosticsWatchdog" /f 2>$null | Out-Null

# 4. Remove legacy service if present
sc.exe delete $ServiceName 2>$null | Out-Null

# 5. Remove startup registry keys
Remove-ItemProperty -Path "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "WindowsDiagnosticsHost" -ErrorAction SilentlyContinue
Remove-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "WindowsDiagnosticsHost" -ErrorAction SilentlyContinue

# 6. Clean up installed binaries and configs
foreach ($dir in $InstallDirs) {
    if (Test-Path $dir) {
        Remove-Item -Path $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host " Watchtower has been completely and cleanly uninstalled." -ForegroundColor Green
`;

    return {
      success: true,
      script: removalScript
    };
  });

  // Dynamic 1-line PowerShell uninstaller generator (Secure Wrapper)
  server.get('/api/uninstall.ps1', async (req, reply) => {
    const protocol = req.protocol || 'http';
    const host = req.headers.host || 'localhost:4000';
    const baseUrl = `${protocol}://${host}`;

    const script = `# Watchtower Secure 1-Click Client Uninstaller
param(
    [Parameter(Mandatory=$false)]
    [string]$Password
)

$ServerBase = "${baseUrl}"

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host " 🛡️  Project Watchtower Protected Uninstaller" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

# 1. Prompt for password if not supplied
if (-not $Password) {
    $securePass = Read-Host -Prompt "Enter Watchtower Parent/Admin Password" -AsSecureString
    $BSTR = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePass)
    $Password = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($BSTR)
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($BSTR)
}

if (-not $Password) {
    Write-Host "❌ Password is required to uninstall Watchtower." -ForegroundColor Red
    return
}

Write-Host "🔐 Authenticating uninstallation with Watchtower server..." -ForegroundColor Cyan

# 2. Authenticate and retrieve dynamic removal script in-memory
try {
    $body = @{ password = $Password } | ConvertTo-Json
    $res = Invoke-RestMethod -Uri "$ServerBase/api/uninstall/execute" -Method Post -Body $body -ContentType "application/json" -ErrorAction Stop

    if ($res -and $res.success -and $res.script) {
        Invoke-Expression $res.script
    } else {
        Write-Host "❌ Failed to retrieve uninstaller payload." -ForegroundColor Red
    }
} catch {
    $errMsg = $_.Exception.Message
    if ($errMsg -match "401") {
        Write-Host "❌ Authentication failed: Incorrect Watchtower password. 5-second retry cooldown active." -ForegroundColor Red
    } elseif ($errMsg -match "429") {
        Write-Host "⚠️ Too many failed attempts. Please wait 5 seconds before retrying." -ForegroundColor Yellow
    } else {
        Write-Host "❌ Server error: $errMsg" -ForegroundColor Red
    }
}
`;
    reply.type('text/plain; charset=utf-8');
    return script;
  });
}




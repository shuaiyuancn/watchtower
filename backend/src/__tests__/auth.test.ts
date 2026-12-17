import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { WatchtowerStore } from '../ledger/store.js';
import { clearAllAuthRateLimits } from '../routes/api.js';

// Deterministic secrets for the test environment. On a fresh data dir the store
// seeds the dashboard password from ADMIN_PASSWORD and the enrollment secret
// from DEVICE_ENROLLMENT_SECRET instead of generating random ones.
const ADMIN_PW = 'watchtower-test-pw';
const ENROLL_SECRET = 'enroll-secret-0123456789';
process.env.ADMIN_PASSWORD = ADMIN_PW;
process.env.DEVICE_ENROLLMENT_SECRET = ENROLL_SECRET;

describe('Watchtower Authentication & Password Protection', () => {
  let tempDir: string;
  let store: WatchtowerStore;

  beforeEach(() => {
    clearAllAuthRateLimits();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-auth-test-'));
    store = new WatchtowerStore(tempDir);
  });

  afterEach(() => {
    clearAllAuthRateLimits();
    try {
      store.close();
    } catch {}
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('seeds the dashboard password from ADMIN_PASSWORD (no hardcoded default)', () => {
    expect(store.verifyPassword(ADMIN_PW)).toBe(true);
    // The old hardcoded default must no longer work.
    expect(store.verifyPassword('0000')).toBe(false);
    expect(store.verifyPassword('')).toBe(false);
  });

  it('creates and verifies session tokens for authenticated parents', () => {
    const token = store.createSessionToken();
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(16);
    expect(store.verifySessionToken(token)).toBe(true);
    expect(store.verifySessionToken('invalid-token')).toBe(false);
    expect(store.verifySessionToken('a.b.c.d')).toBe(false);
  });

  it('invalidates all existing session tokens on revokeAllSessions (logout)', () => {
    const token = store.createSessionToken();
    expect(store.verifySessionToken(token)).toBe(true);
    store.revokeAllSessions();
    expect(store.verifySessionToken(token)).toBe(false);
    // Newly issued tokens work again.
    const fresh = store.createSessionToken();
    expect(store.verifySessionToken(fresh)).toBe(true);
  });

  it('expires session tokens after the configured TTL', () => {
    vi.useFakeTimers();
    try {
      const token = store.createSessionToken();
      expect(store.verifySessionToken(token)).toBe(true);
      // Default TTL is 12h; advance 13h.
      vi.advanceTimersByTime(13 * 60 * 60 * 1000);
      expect(store.verifySessionToken(token)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows changing password and invalidates old password', () => {
    expect(store.verifyPassword(ADMIN_PW)).toBe(true);
    store.setPassword('9876543210');
    expect(store.verifyPassword(ADMIN_PW)).toBe(false);
    expect(store.verifyPassword('9876543210')).toBe(true);
  });

  it('persists changed password across store restarts', () => {
    store.setPassword('secret-parent-pin');
    store.close();

    const reopenedStore = new WatchtowerStore(tempDir);
    expect(reopenedStore.verifyPassword(ADMIN_PW)).toBe(false);
    expect(reopenedStore.verifyPassword('secret-parent-pin')).toBe(true);
    reopenedStore.close();
  });

  // ---- Device authentication (C1) ----

  it('issues device tokens bound to a single deviceId', () => {
    const token = store.createDeviceToken('PC-ALICE');
    expect(store.verifyDeviceToken('PC-ALICE', token)).toBe(true);
    // A token for one device must not authenticate another.
    expect(store.verifyDeviceToken('PC-BOB', token)).toBe(false);
    // Tampered / malformed tokens fail.
    expect(store.verifyDeviceToken('PC-ALICE', token + 'x')).toBe(false);
    expect(store.verifyDeviceToken('PC-ALICE', 'garbage')).toBe(false);
    expect(store.verifyDeviceToken('PC-ALICE', '')).toBe(false);
  });

  it('verifies the enrollment secret', () => {
    expect(store.verifyEnrollmentSecret(ENROLL_SECRET)).toBe(true);
    expect(store.verifyEnrollmentSecret('wrong-secret')).toBe(false);
    expect(store.verifyEnrollmentSecret('')).toBe(false);
  });

  // ---- WS tickets (H3) ----

  it('issues single-use WebSocket tickets', () => {
    const ticket = store.createWsTicket();
    expect(store.consumeWsTicket(ticket)).toBe(true);
    // Second use fails (single-use).
    expect(store.consumeWsTicket(ticket)).toBe(false);
    expect(store.consumeWsTicket('never-issued')).toBe(false);
  });

  it('enforces exponential backoff and lockout on failed password attempts', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // 1. First bad attempt -> 401 with a 5s Retry-After.
    const badLogin1 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '192.168.1.50' },
      payload: { password: 'wrong' }
    });
    expect(badLogin1.statusCode).toBe(401);
    const badBody1 = JSON.parse(badLogin1.body);
    expect(badBody1.retryAfter).toBe(5);
    expect(badLogin1.headers['retry-after']).toBe('5');

    // 2. Immediate retry from same IP -> 429, even with the correct password.
    const rapidAttempt = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '192.168.1.50' },
      payload: { password: ADMIN_PW }
    });
    expect(rapidAttempt.statusCode).toBe(429);
    const rapidBody = JSON.parse(rapidAttempt.body);
    expect(rapidBody.success).toBe(false);
    expect(rapidBody.error).toContain('Too many password attempts');

    // 3. A different IP is not blocked.
    const otherIpLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '192.168.1.99' },
      payload: { password: ADMIN_PW }
    });
    expect(otherIpLogin.statusCode).toBe(200);

    await app.close();
  }, 15000);

  it('cannot bypass the rate limiter by spoofing X-Forwarded-For (H1)', async () => {
    // With TRUST_PROXY defaulting to 1 hop, req.ip is the single XFF entry the
    // trusted proxy set; injecting a chain does not let an attacker rotate IPs.
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '203.0.113.7' },
      payload: { password: 'wrong' }
    });
    expect(first.statusCode).toBe(401);

    // Attacker appends a fake left-most IP; the trusted-hop resolution still
    // resolves to the same client, so this is rate limited.
    const spoofed = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.7' },
      payload: { password: 'wrong' }
    });
    expect(spoofed.statusCode).toBe(429);

    await app.close();
  }, 15000);

  it('verifies REST API auth routes and protects device endpoints', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // 1. Unauthenticated request to /api/devices should be 401.
    const unauthRes = await app.inject({ method: 'GET', url: '/api/devices' });
    expect(unauthRes.statusCode).toBe(401);

    // 1b. Percent-encoding the path must not get past the auth check.
    for (const url of ['/api/%64evices', '/api/devices%2F', '/api/%64evices/abc/policy']) {
      const encodedRes = await app.inject({ method: 'GET', url });
      expect([401, 404]).toContain(encodedRes.statusCode);
    }
    const encodedList = await app.inject({ method: 'GET', url: '/api/%64evices' });
    expect(encodedList.statusCode).toBe(401);

    // 2. Tokens in the query string are no longer accepted (H3).
    const goodLoginForToken = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.0.5.1' },
      payload: { password: ADMIN_PW }
    });
    const { token: qToken } = JSON.parse(goodLoginForToken.body);
    const queryTokenRes = await app.inject({
      method: 'GET',
      url: `/api/devices?token=${encodeURIComponent(qToken)}`
    });
    expect(queryTokenRes.statusCode).toBe(401);

    clearAllAuthRateLimits();

    // 3. Successful login with the configured admin password.
    const goodLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.0.0.1' },
      payload: { password: ADMIN_PW }
    });
    expect(goodLogin.statusCode).toBe(200);
    const { token } = JSON.parse(goodLogin.body);
    expect(token).toBeTruthy();

    // 4. Authenticated request to /api/devices with Bearer token.
    const authDevices = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${token}` }
    });
    expect(authDevices.statusCode).toBe(200);

    // 5. A short password is rejected (M4).
    const weakChange = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { 'x-forwarded-for': '10.0.0.1', authorization: `Bearer ${token}` },
      payload: { currentPassword: ADMIN_PW, newPassword: 'short' }
    });
    expect(weakChange.statusCode).toBe(400);

    clearAllAuthRateLimits();

    // 6. Change password to a compliant value.
    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { 'x-forwarded-for': '10.0.0.1', authorization: `Bearer ${token}` },
      payload: { currentPassword: ADMIN_PW, newPassword: 'new-strong-pass' }
    });
    expect(changeRes.statusCode).toBe(200);
    const { token: newToken } = JSON.parse(changeRes.body);
    expect(newToken).toBeTruthy();

    // 7. The token issued before the password change is revoked (H2).
    const staleRes = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${token}` }
    });
    expect(staleRes.statusCode).toBe(401);

    // 8. Old password no longer works; new one does.
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.0.0.2' },
      payload: { password: ADMIN_PW }
    });
    expect(oldLogin.statusCode).toBe(401);

    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.0.0.3' },
      payload: { password: 'new-strong-pass' }
    });
    expect(newLogin.statusCode).toBe(200);

    await app.close();
  }, 20000);

  it('enrolls devices only with the correct enrollment secret (C1)', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // Wrong secret -> 401.
    const badEnroll = await app.inject({
      method: 'POST',
      url: '/api/devices/enroll',
      headers: { 'x-forwarded-for': '10.1.0.1' },
      payload: { deviceId: 'PC-KID', enrollmentSecret: 'nope' }
    });
    expect(badEnroll.statusCode).toBe(401);

    clearAllAuthRateLimits();

    // Correct secret -> a device-bound token.
    const goodEnroll = await app.inject({
      method: 'POST',
      url: '/api/devices/enroll',
      headers: { 'x-forwarded-for': '10.1.0.2' },
      payload: { deviceId: 'PC-KID', enrollmentSecret: ENROLL_SECRET }
    });
    expect(goodEnroll.statusCode).toBe(200);
    const { token: deviceToken } = JSON.parse(goodEnroll.body);
    expect(store.verifyDeviceToken('PC-KID', deviceToken)).toBe(true);

    await app.close();
  }, 15000);

  it('issues WS tickets only to authenticated dashboards (H3)', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // No token -> 401.
    const noAuth = await app.inject({ method: 'POST', url: '/api/auth/ws-ticket' });
    expect(noAuth.statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.2.0.1' },
      payload: { password: ADMIN_PW }
    });
    const { token } = JSON.parse(login.body);

    const ticketRes = await app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${token}` }
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = JSON.parse(ticketRes.body);
    expect(ticket).toBeTruthy();

    await app.close();
  }, 15000);

  it('adds/removes time for today only (no password; base limit untouched)', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    const login = await app.inject({
      method: 'POST', url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.9.0.1' },
      payload: { password: ADMIN_PW }
    });
    const { token } = JSON.parse(login.body);
    const auth = { authorization: `Bearer ${token}`, 'x-forwarded-for': '10.9.0.1' };

    const created = await app.inject({
      method: 'POST', url: '/api/children',
      headers: auth, payload: { name: 'Leo', timeZone: 'UTC' }
    });
    expect(created.statusCode).toBe(201);
    const childId = JSON.parse(created.body).child.id;

    // Add +60 min with NO password confirmation -> 200.
    const add = await app.inject({
      method: 'POST', url: `/api/children/${childId}/grant-time`,
      headers: auth, payload: { extraMinutes: 60 }
    });
    expect(add.statusCode).toBe(200);
    expect(JSON.parse(add.body).bonusSecondsToday).toBe(60 * 60);

    // Remove 120 min: today's adjustment goes to -60m; the base daily limit is
    // NOT changed.
    const remove = await app.inject({
      method: 'POST', url: `/api/children/${childId}/grant-time`,
      headers: auth, payload: { extraMinutes: -120 }
    });
    expect(remove.statusCode).toBe(200);
    expect(JSON.parse(remove.body).bonusSecondsToday).toBe(-60 * 60);

    // Base daily limit is still the default.
    const childRes = await app.inject({ method: 'GET', url: `/api/children/${childId}`, headers: auth });
    expect(JSON.parse(childRes.body).child.dailyGlobalLimitSeconds).toBe(86400);

    await app.close();
  }, 15000);

  it('changes child quotas, locks, and device links with just a session token (no re-auth) and removes old device policy endpoints', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app, store: serverStore } = await createServer();

    // Unauthenticated requests to /api/children and percent-encoded paths are rejected.
    expect((await app.inject({ method: 'GET', url: '/api/children' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/%63hildren' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/%64evices' })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: '/api/children',
      payload: { name: 'Leo' }
    })).statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST', url: '/api/auth/login',
      headers: { 'x-forwarded-for': '10.9.1.1' },
      payload: { password: ADMIN_PW }
    });
    const { token } = JSON.parse(login.body);
    const auth = { authorization: `Bearer ${token}` };

    // Create a child
    const created = await app.inject({
      method: 'POST', url: '/api/children',
      headers: auth, payload: { name: 'Leo', timeZone: 'America/Los_Angeles' }
    });
    expect(created.statusCode).toBe(201);
    const childId = JSON.parse(created.body).child.id;

    // Removed per-device policy endpoints return 404.
    expect((await app.inject({ method: 'POST', url: '/api/devices/PC-2/policy', headers: auth, payload: { dailyGlobalLimitSeconds: 3600 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/devices/PC-2/policy', headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/devices/PC-2/grant-time', headers: auth, payload: { extraMinutes: 15 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/devices/PC-2/emergency-lock', headers: auth, payload: { locked: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/devices/PC-2/app-category', headers: auth, payload: { app: 'chrome.exe', category: 'Games' } })).statusCode).toBe(404);

    // Unknown device IDs return 404 on link and manual-lock, and do not create a record.
    expect((await app.inject({
      method: 'PUT', url: '/api/devices/never-seen/child',
      headers: auth, payload: { childId }
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST', url: '/api/devices/never-seen/manual-lock',
      headers: auth, payload: { locked: true }
    })).statusCode).toBe(404);
    expect(serverStore.hasDevice('never-seen')).toBe(false);

    // Quota change on child with just the session token -> 200, no confirmPassword needed.
    // emergencyLock in the policy body is ignored (changes only via its own endpoint).
    const ok = await app.inject({
      method: 'POST', url: `/api/children/${childId}/policy`,
      headers: auth, payload: { dailyGlobalLimitSeconds: 3600, emergencyLock: true }
    });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).child.dailyGlobalLimitSeconds).toBe(3600);
    expect(JSON.parse(ok.body).child.emergencyLock).toBe(false);

    // Register PC-2 as a known device, then link it to the child; deleting while linked returns 409.
    serverStore.ensureDevice('PC-2');
    const linkRes = await app.inject({
      method: 'PUT', url: '/api/devices/PC-2/child',
      headers: auth, payload: { childId }
    });
    expect(linkRes.statusCode).toBe(200);
    expect(JSON.parse(linkRes.body).device.childId).toBe(childId);

    const delWhileLinked = await app.inject({
      method: 'DELETE', url: `/api/children/${childId}`,
      headers: auth
    });
    expect(delWhileLinked.statusCode).toBe(409);

    // Child emergency lock and unlock, both without re-auth.
    const lock = await app.inject({
      method: 'POST', url: `/api/children/${childId}/emergency-lock`,
      headers: auth, payload: { locked: true }
    });
    expect(lock.statusCode).toBe(200);
    expect(JSON.parse(lock.body).emergencyLock).toBe(true);

    const unlock = await app.inject({
      method: 'POST', url: `/api/children/${childId}/emergency-lock`,
      headers: auth, payload: { locked: false }
    });
    expect(unlock.statusCode).toBe(200);
    expect(JSON.parse(unlock.body).emergencyLock).toBe(false);

    // Per-device manual lock without re-auth.
    const manualLock = await app.inject({
      method: 'POST', url: '/api/devices/PC-2/manual-lock',
      headers: auth, payload: { locked: true }
    });
    expect(manualLock.statusCode).toBe(200);
    expect(JSON.parse(manualLock.body).manualLock).toBe(true);

    // History days parameter is clamped cleanly (1..90).
    const historyRes = await app.inject({
      method: 'GET', url: `/api/children/${childId}/history?days=9999`,
      headers: auth
    });
    expect(historyRes.statusCode).toBe(200);

    // Rename & change timeZone via PATCH.
    const patchRes = await app.inject({
      method: 'PATCH', url: `/api/children/${childId}`,
      headers: auth, payload: { name: 'Leo Jr', timeZone: 'Asia/Tokyo' }
    });
    expect(patchRes.statusCode).toBe(200);
    expect(JSON.parse(patchRes.body).child.name).toBe('Leo Jr');
    expect(JSON.parse(patchRes.body).child.timeZone).toBe('Asia/Tokyo');

    // Unlink device, then delete child succeeds.
    const unlinkRes = await app.inject({
      method: 'PUT', url: '/api/devices/PC-2/child',
      headers: auth, payload: { childId: null }
    });
    expect(unlinkRes.statusCode).toBe(200);
    expect(JSON.parse(unlinkRes.body).device.childId).toBeNull();

    const delAfterUnlink = await app.inject({
      method: 'DELETE', url: `/api/children/${childId}`,
      headers: auth
    });
    expect(delAfterUnlink.statusCode).toBe(200);

    await app.close();
  }, 15000);

  it('protects uninstaller script: requires parent password and hides cleanup commands in dynamic payload', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // 1. GET /api/uninstall.ps1 returns ONLY the wrapper, not the raw removal commands.
    const uninstallerWrapperRes = await app.inject({ method: 'GET', url: '/api/uninstall.ps1' });
    expect(uninstallerWrapperRes.statusCode).toBe(200);
    const wrapperScript = uninstallerWrapperRes.body;
    expect(wrapperScript).toContain('/api/uninstall/execute');
    expect(wrapperScript).toContain('Read-Host');
    expect(wrapperScript).not.toContain('Stop-Process -Name "watchtower"');
    expect(wrapperScript).not.toContain('Unregister-ScheduledTask');
    expect(wrapperScript).not.toContain('Remove-ItemProperty');

    // 2. Wrong password -> 401.
    const badUninstallRes = await app.inject({
      method: 'POST',
      url: '/api/uninstall/execute',
      headers: { 'x-forwarded-for': '10.0.0.10' },
      payload: { password: 'wrong-password' }
    });
    expect(badUninstallRes.statusCode).toBe(401);

    // 3. Immediate retry from same IP -> 429.
    const rateLimitedRes = await app.inject({
      method: 'POST',
      url: '/api/uninstall/execute',
      headers: { 'x-forwarded-for': '10.0.0.10' },
      payload: { password: ADMIN_PW }
    });
    expect(rateLimitedRes.statusCode).toBe(429);

    clearAllAuthRateLimits();

    // 4. Correct password -> removal script payload.
    const goodUninstallRes = await app.inject({
      method: 'POST',
      url: '/api/uninstall/execute',
      headers: { 'x-forwarded-for': '10.0.0.10' },
      payload: { password: ADMIN_PW }
    });
    expect(goodUninstallRes.statusCode).toBe(200);
    const goodUninstallBody = JSON.parse(goodUninstallRes.body);
    expect(goodUninstallBody.success).toBe(true);
    expect(goodUninstallBody.script).toContain('Stop-Process -Name "watchtower"');
    expect(goodUninstallBody.script).toContain('Unregister-ScheduledTask');
    expect(goodUninstallBody.script).toContain('SystemDiagnosticsUpdateTask');

    await app.close();
  }, 15000);

  it('installer: ?user= selects the hardened admin-run mode and is sanitized', async () => {
    const { createServer } = await import('../server.js');
    process.env.DATA_DIR = tempDir;
    const { app } = await createServer();

    // Default: no target account, classic per-user install.
    const plain = await app.inject({ method: 'GET', url: '/api/install.ps1' });
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toContain('$TargetUser = ""');

    // Hardened: target account is embedded, with the lock-down, SYSTEM supervisor, and SYSTEM updater.
    const hardened = await app.inject({ method: 'GET', url: '/api/install.ps1?user=Leo%20Y' });
    expect(hardened.body).toContain('$TargetUser = "Leo Y"');
    expect(hardened.body).toContain('--supervise --user-sid $($TargetSid.Value)');
    expect(hardened.body).toContain('/inheritance:r');
    expect(hardened.body).toContain('SystemDiagnosticsUpdateTask');
    // The SYSTEM updater checks for a new release every 30 minutes.
    expect(hardened.body).toContain('-RepetitionInterval (New-TimeSpan -Minutes 30)');
    // ...and restores the binary when it is missing instead of hashing a file that is not there.
    expect(hardened.body).toContain('if ((Test-Path $exe) -and ((Get-FileHash $exe');

    // SYSTEM supervisor: runs watchtower.exe --supervise in session 0 as SYSTEM/Highest,
    // keeping the client running as SYSTEM in the target user's interactive session.
    expect(hardened.body).toContain('Register-ScheduledTask -TaskName $WatchdogTaskName -Action $wdAction');
    expect(hardened.body).toContain('New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest');
    expect(hardened.body).toContain('Start-ScheduledTask -TaskName $taskName');
    // The updater stops and restarts the supervisor task directly; update.lock is no longer used.
    expect(hardened.body).not.toContain('New-Item -Path $lock');

    // Injection attempt: quotes, $, backticks, ; and parentheses are stripped.
    const evil = await app.inject({
      method: 'GET',
      url: '/api/install.ps1?user=' + encodeURIComponent('x"; Remove-Item C:\\ -Recurse; $(calc) `n #')
    });
    const line = evil.body.split('\n').find((l) => l.startsWith('$TargetUser = '))!;
    expect(line).toBe('$TargetUser = "x Remove-Item C\\ -Recurse calc n"');

    await app.close();
  }, 15000);
});

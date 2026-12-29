import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { clearAllAuthRateLimits } from '../routes/api.js';

const ADMIN_PW = 'watchtower-win-test-pw';
const ENROLL_SECRET = 'enroll-secret-0123456789';
process.env.ADMIN_PASSWORD = ADMIN_PW;
process.env.DEVICE_ENROLLMENT_SECRET = ENROLL_SECRET;

function detectPowerShell(): string | null {
  for (const bin of ['powershell.exe', 'pwsh']) {
    const res = spawnSync(bin, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
    if (res.status === 0) return bin;
  }
  return null;
}

const POWERSHELL_BIN = detectPowerShell();

let tempDir: string;
let scriptDir: string;
let app: Awaited<ReturnType<typeof import('../server.js')['createServer']>>['app'];

/**
 * Write a PowerShell script as UTF-8 and parse it with PowerShell's AST parser
 * (`[System.Management.Automation.Language.Parser]::ParseInput`) without
 * executing it. Skips the parse step when neither `powershell.exe` nor `pwsh`
 * is installed.
 */
function expectValidPowerShell(name: string, content: string): void {
  const file = path.join(scriptDir, name);
  fs.writeFileSync(file, content, 'utf8');
  if (!POWERSHELL_BIN) return;

  const parseCmd = [
    '$text = [System.IO.File]::ReadAllText($env:WT_PARSE_FILE, [System.Text.Encoding]::UTF8)',
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit $errors.Count }',
    'exit 0'
  ].join('; ');

  const res = spawnSync(
    POWERSHELL_BIN,
    ['-NoProfile', '-NonInteractive', '-Command', parseCmd],
    { encoding: 'utf8', env: { ...process.env, WT_PARSE_FILE: file } }
  );
  expect(res.stderr, `${name} parse errors:\n${res.stderr}`).toBe('');
  expect(res.status, `${name} exited with ${res.status}`).toBe(0);
}

function extractEmbeddedUpdatePs1(installScript: string): string {
  const match = installScript.match(/\$UpdaterScript = @'\r?\n([\s\S]*?)\r?\n'@/);
  expect(match, 'embedded $UpdaterScript here-string must be present').not.toBeNull();
  return match![1];
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-win-test-'));
  scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchtower-win-scripts-'));
  process.env.DATA_DIR = tempDir;
  const { createServer } = await import('../server.js');
  ({ app } = await createServer());
});

afterAll(async () => {
  await app.close();
  for (const d of [tempDir, scriptDir]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

beforeEach(() => clearAllAuthRateLimits());

describe('GET /api/install.ps1 (hardened mode)', () => {
  it('configures SYSTEM supervisor, locked-down ACL, updated updater, and truthful final check', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/install.ps1?user=kid&key=${ENROLL_SECRET}`,
      headers: { host: 'watchtower.example.com', 'x-forwarded-proto': 'https' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    const s = res.body;

    expect(s).toContain('$TargetUser = "kid"');
    expect(s).toContain(`$EnrollKey = "${ENROLL_SECRET}"`);
    expect(s).toContain('server_url = "wss://watchtower.example.com/ws/client"');

    // Isolate the hardened block (ends with return before the non-hardened path).
    const hardenedStart = s.indexOf('if ($TargetSid) {\n    # 1. If the install path is a reparse point');
    const plainStart = s.indexOf('# ---- Non-hardened install path');
    expect(hardenedStart).toBeGreaterThan(-1);
    expect(plainStart).toBeGreaterThan(hardenedStart);
    const hardenedBlock = s.slice(hardenedStart, plainStart);
    expect(hardenedBlock).toContain('return\n}');

    // 1. Reparse point check removes only the link itself before any icacls /T,
    //    and adds a best-effort Defender exclusion scoped to $InstallDir right after creating it.
    const reparseIdx = hardenedBlock.indexOf('[IO.FileAttributes]::ReparsePoint');
    const createDirIdx = hardenedBlock.indexOf('New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null');
    const defenderExclIdx = hardenedBlock.indexOf('Add-MpPreference -ExclusionPath $InstallDir -ErrorAction SilentlyContinue');
    const firstIcaclsTIdx = hardenedBlock.indexOf('icacls.exe $InstallDir /setowner "*S-1-5-32-544" /T /C');
    expect(reparseIdx).toBeGreaterThan(-1);
    expect(createDirIdx).toBeGreaterThan(reparseIdx);
    expect(defenderExclIdx).toBeGreaterThan(createDirIdx);
    expect(firstIcaclsTIdx).toBeGreaterThan(defenderExclIdx);
    expect(hardenedBlock).toContain('try { Add-MpPreference -ExclusionPath $InstallDir -ErrorAction SilentlyContinue } catch {}');
    expect(hardenedBlock).toContain('[IO.Directory]::Delete($InstallDir)');
    expect(hardenedBlock).toContain('[IO.File]::Delete($InstallDir)');

    // 2. Download & SHA-256 verification happen inside the locked folder while
    //    keeping the child's RX grant (no write), BEFORE any Stop-ScheduledTask
    //    and BEFORE removing the child's grant.
    const tempAclIdx = hardenedBlock.indexOf(
      'icacls.exe $InstallDir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*$($TargetSid.Value):(OI)(CI)RX"'
    );
    const shaVerifyIdx = hardenedBlock.indexOf('Get-FileHash -LiteralPath $TempExe -Algorithm SHA256');
    const failBailIdx = hardenedBlock.indexOf('Nothing was changed; please run the installer again');
    const removeChildGrantIdx = hardenedBlock.indexOf('icacls.exe $InstallDir /remove "*$($TargetSid.Value)"');
    const firstStopTaskIdx = hardenedBlock.indexOf('Stop-ScheduledTask');
    const cleanDirIdx = hardenedBlock.indexOf('Get-ChildItem -LiteralPath $InstallDir');
    const moveExeIdx = hardenedBlock.indexOf('Move-Item -LiteralPath $TempExe -Destination $BinaryPath -Force -ErrorAction Stop');
    const resetChildrenAclIdx = hardenedBlock.indexOf('icacls.exe "$InstallDir\\*" /reset /T /C');

    expect(tempAclIdx).toBeGreaterThan(firstIcaclsTIdx);
    expect(shaVerifyIdx).toBeGreaterThan(tempAclIdx);
    expect(failBailIdx).toBeGreaterThan(shaVerifyIdx);
    expect(removeChildGrantIdx).toBeGreaterThan(failBailIdx);
    expect(firstStopTaskIdx).toBeGreaterThan(shaVerifyIdx);
    expect(cleanDirIdx).toBeGreaterThan(firstStopTaskIdx);
    expect(moveExeIdx).toBeGreaterThan(cleanDirIdx);
    expect(resetChildrenAclIdx).toBeGreaterThan(moveExeIdx);

    // Retry loop deletes planted files and moves verified exe into place.
    expect(hardenedBlock).toContain('for ($attempt = 1; $attempt -le 5; $attempt++)');
    expect(hardenedBlock).toContain('Where-Object { $_.Name -ine $tempExeLeaf }');

    // Hardened mode registers SystemDiagnosticsWatchdog running --supervise as SYSTEM/Highest
    // with startup + 1-minute repeat, IgnoreNew, no time limit, restart on failure, battery allowed.
    expect(hardenedBlock).toContain(
      'New-ScheduledTaskAction -Execute $BinaryPath -Argument "--supervise --user-sid $($TargetSid.Value) --config `"$ConfigPath`""'
    );
    expect(hardenedBlock).toContain('New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)');
    expect(hardenedBlock).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(hardenedBlock).toContain('New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest');
    expect(hardenedBlock).toContain('-MultipleInstances IgnoreNew');
    expect(hardenedBlock).toContain('-ExecutionTimeLimit (New-TimeSpan -Days 0)');
    expect(hardenedBlock).toContain('-RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)');
    expect(hardenedBlock).toContain('-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries');
    expect(hardenedBlock).toContain('Register-ScheduledTask -TaskName $WatchdogTaskName');
    expect(hardenedBlock).toContain('Start-ScheduledTask -TaskName $WatchdogTaskName');

    // Supervisor task is exported to supervisor-task.xml right after registration (and before ACL reset)
    // so the updater can re-register it if Defender deletes the scheduled task.
    const registerWatchdogIdx = hardenedBlock.indexOf('Register-ScheduledTask -TaskName $WatchdogTaskName');
    const exportWatchdogIdx = hardenedBlock.indexOf(
      'Export-ScheduledTask -TaskName $WatchdogTaskName -ErrorAction Stop | Set-Content -Path "$InstallDir\\supervisor-task.xml" -Encoding Unicode -Force'
    );
    expect(exportWatchdogIdx).toBeGreaterThan(registerWatchdogIdx);
    expect(resetChildrenAclIdx).toBeGreaterThan(exportWatchdogIdx);

    // Hardened mode does NOT register SystemDiagnosticsHostTask and does NOT write watchdog.ps1.
    expect(hardenedBlock).not.toContain('Register-ScheduledTask -TaskName "SystemDiagnosticsHostTask"');
    expect(hardenedBlock).not.toContain('Set-Content -Path $WatchdogPath');

    // Truthful final status checks both swap success and running supervisor state.
    expect(hardenedBlock).toContain('$wdTask = Get-ScheduledTask -TaskName $WatchdogTaskName');
    expect(hardenedBlock).toContain("$wdTask.State -eq 'Running'");
    expect(hardenedBlock).toContain('if (-not $SwapOk)');
    expect(hardenedBlock).toContain('elseif (-not $wdRunning)');

    // Embedded update.ps1 retries stop/kill/wait/move up to 3 times, restores missing exe, no update.lock.
    const updater = extractEmbeddedUpdatePs1(s);
    expect(updater).toContain("$taskName = 'SystemDiagnosticsWatchdog'");
    expect(updater).toContain('for ($attempt = 1; $attempt -le 3; $attempt++)');
    expect(updater).toContain('Stop-ScheduledTask -TaskName $taskName');
    expect(updater).toContain("Stop-Process -Name 'watchtower' -Force");
    expect(updater).toContain('Move-Item $new $exe -Force -ErrorAction Stop');
    expect(updater).toContain('finally {');
    expect(updater).toContain('if (Test-Path $exe)');
    expect(updater).toContain('$dir = Split-Path $exe');
    expect(updater).toContain('$xmlPath = "$dir\\supervisor-task.xml"');
    const reregisterIdx = updater.indexOf(
      'Register-ScheduledTask -TaskName $taskName -Xml (Get-Content $xmlPath -Raw) -Force -ErrorAction SilentlyContinue'
    );
    const startTaskIdx = updater.indexOf('Start-ScheduledTask -TaskName $taskName');
    expect(reregisterIdx).toBeGreaterThan(-1);
    expect(startTaskIdx).toBeGreaterThan(reregisterIdx);
    expect(updater).toContain('(Test-Path $exe) -and ((Get-FileHash $exe -Algorithm SHA256)');
    expect(updater).not.toContain('update.lock');
    expect(updater).not.toContain('SystemDiagnosticsHostTask');

    // No unescaped template interpolations left behind.
    expect(s).not.toContain('${');

    expectValidPowerShell('install-hardened.ps1', s);
    expectValidPowerShell('update.ps1', updater);
  });
});

describe('GET /api/install.ps1 (plain mode)', () => {
  it('keeps the per-user logon task and immediate background start intact', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/install.ps1',
      headers: { host: 'localhost:4000' }
    });
    expect(res.statusCode).toBe(200);
    const s = res.body;
    expect(s).toContain('$TargetUser = ""');
    expect(s).toContain('server_url = "ws://localhost:4000/ws/client"');
    expect(s).toContain('New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME');
    expect(s).toContain('Register-ScheduledTask -TaskName "SystemDiagnosticsHostTask"');
    expect(s).toContain('Start-Process -FilePath $BinaryPath -ArgumentList @("--config", "$ConfigPath")');

    // Non-hardened path also adds a best-effort Defender exclusion scoped to $InstallDir.
    const plainStart = s.indexOf('# ---- Non-hardened install path');
    expect(plainStart).toBeGreaterThan(-1);
    const plainBlock = s.slice(plainStart);
    const plainCreateDirIdx = plainBlock.indexOf('New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null');
    const plainDefenderExclIdx = plainBlock.indexOf('try { Add-MpPreference -ExclusionPath $InstallDir -ErrorAction SilentlyContinue } catch {}');
    expect(plainCreateDirIdx).toBeGreaterThan(-1);
    expect(plainDefenderExclIdx).toBeGreaterThan(plainCreateDirIdx);

    expectValidPowerShell('install-plain.ps1', s);
  });

  it('sanitizes hostile user, key, and host inputs so generated PowerShell parses cleanly', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/install.ps1?user=' + encodeURIComponent('kid"$(calc.exe)`n;rm') +
           '&key=' + encodeURIComponent('k"$(whoami)`x'),
      headers: { host: 'evil.com"$(id)`x;rm' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('$(calc.exe)');
    expect(res.body).not.toContain('$(whoami)');
    expect(res.body).not.toContain('$(id)');
    expectValidPowerShell('install-hostile.ps1', res.body);
  });
});

describe('Windows uninstall scripts', () => {
  it('uninstaller wrapper and removal payload parse cleanly and stop/unregister tasks before killing processes', async () => {
    const wrapper = await app.inject({
      method: 'GET',
      url: '/api/uninstall.ps1',
      headers: { host: 'watchtower.example.com' }
    });
    expect(wrapper.statusCode).toBe(200);
    expectValidPowerShell('uninstall.ps1', wrapper.body);

    const execRes = await app.inject({
      method: 'POST',
      url: '/api/uninstall/execute',
      headers: { 'x-forwarded-for': '10.0.0.50' },
      payload: { password: ADMIN_PW }
    });
    expect(execRes.statusCode).toBe(200);
    const removal = JSON.parse(execRes.body).script as string;

    // Order check: stop tasks -> unregister tasks -> stop processes -> remove install dirs.
    const stopUpdate = removal.indexOf('Stop-ScheduledTask -TaskName "SystemDiagnosticsUpdateTask"');
    const stopWatchdog = removal.indexOf('Stop-ScheduledTask -TaskName $WatchdogTaskName');
    const unregWatchdog = removal.indexOf('Unregister-ScheduledTask -TaskName $WatchdogTaskName');
    const stopProc = removal.indexOf('Stop-Process -Name "watchtower" -Force');
    const removeDir = removal.indexOf('Remove-Item -Path $dir -Recurse -Force');
    expect(stopUpdate).toBeGreaterThan(-1);
    expect(stopWatchdog).toBeGreaterThan(stopUpdate);
    expect(unregWatchdog).toBeGreaterThan(stopWatchdog);
    expect(stopProc).toBeGreaterThan(unregWatchdog);
    expect(removeDir).toBeGreaterThan(stopProc);

    expectValidPowerShell('remove.ps1', removal);
  });

  it('CI supervisor smoke test script parses cleanly', () => {
    const smokePath = path.resolve(process.cwd(), '../client/tests/supervisor-smoke.ps1');
    const fallbackPath = path.resolve(process.cwd(), 'client/tests/supervisor-smoke.ps1');
    const resolved = fs.existsSync(smokePath) ? smokePath : fallbackPath;
    const smoke = fs.readFileSync(resolved, 'utf8');
    expect(smoke).toContain('--supervise');
    expect(smoke).toContain('ws://127.0.0.1:9/ws/client');
    expect(smoke).toContain('AcceptWebSocketAsync');
    expect(smoke).toContain('shouldLogoffUser');
    expect(smoke).toContain('LogonUI.exe');
    expect(smoke).toContain('supervisor.log');
    expect(smoke).toContain('client.log');
    expectValidPowerShell('supervisor-smoke.ps1', smoke);
  });
});

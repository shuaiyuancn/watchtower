param(
    [Parameter(Mandatory = $true)]
    [string]$ExePath
)

$ErrorActionPreference = 'Stop'

$TestDir = 'C:\ProgramData\WatchtowerSupervisorSmoke'
$TestExe = Join-Path $TestDir 'watchtower.exe'
$TestConfig = Join-Path $TestDir 'config.json'
$TestState = Join-Path $TestDir 'state.json'
$SupervisorLog = Join-Path $TestDir 'supervisor.log'
$ClientLog = Join-Path $TestDir 'client.log'
$TaskName = 'WatchtowerSupervisorSmokeTest'
$StdUserName = 'wt_smoke_std'
$StdUserPassword = "Wt!Smoke#2026$((Get-Random -Minimum 1000 -Maximum 9999))"

$wsListener = $null
$wsRunspace = $null
$wsAsync = $null
$wsErrLog = $null

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,
        [Parameter(Mandatory = $true)]
        [string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Get-SessionLockState {
    param([int]$SessionId)
    $logonUi = @(Get-CimInstance Win32_Process -Filter "Name = 'LogonUI.exe'" -ErrorAction SilentlyContinue |
        Where-Object { [int]$_.SessionId -eq $SessionId })
    if ($logonUi.Count -gt 0) {
        return "locked (LogonUI.exe PID=$($logonUi[0].ProcessId) running in session $SessionId)"
    }
    $qsLines = @(query session 2>&1)
    $discLine = $qsLines | Where-Object { $_ -match "\b$SessionId\s+Disc\b" } | Select-Object -First 1
    if ($discLine) {
        return "disconnected (query session showed session $SessionId as Disc)"
    }
    return $null
}

function Stop-SupervisorAndWait {
    param([int]$TimeoutSeconds = 10)
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $stopDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $stopDeadline) {
        if (@(Get-SmokeProcesses).Count -eq 0) { break }
        Start-Sleep -Milliseconds 500
    }
    $rem = @(Get-SmokeProcesses)
    if ($rem.Count -ne 0) {
        throw "Expected all Watchtower processes to stop with the supervisor task, but $($rem.Count) remained."
    }
}

function Get-LogLinesSince {
    param(
        [string]$Path,
        [int]$StartLine
    )
    if (-not (Test-Path -LiteralPath $Path)) {
        return @()
    }
    try {
        $all = @(Get-Content -LiteralPath $Path -ErrorAction Stop)
        if ($StartLine -ge $all.Count) {
            return @()
        }
        return @($all[$StartLine..($all.Count - 1)])
    } catch {
        return @()
    }
}

function Get-SmokeProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'watchtower.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            ($_.ExecutablePath -and ($_.ExecutablePath -ieq $TestExe)) -or
            ($_.CommandLine -and ($_.CommandLine -like "*$TestDir*"))
        } |
        ForEach-Object {
            $ownerInfo = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue
            $owner = if ($ownerInfo -and $ownerInfo.User) {
                if ($ownerInfo.Domain) { "$($ownerInfo.Domain)\$($ownerInfo.User)" } else { $ownerInfo.User }
            } else {
                '<unknown>'
            }
            [PSCustomObject]@{
                ProcessId   = [int]$_.ProcessId
                SessionId   = [int]$_.SessionId
                Owner       = $owner
                CommandLine = [string]$_.CommandLine
            }
        }
}

function Write-Details {
    Write-Host '--- Active sessions ---'
    try {
        query session 2>&1 | ForEach-Object { Write-Host "  $_" }
    } catch {
        Write-Host '  (query session unavailable)'
    }
    Write-Host '--- Smoke watchtower processes ---'
    $procs = @(Get-SmokeProcesses)
    if ($procs.Count -eq 0) {
        Write-Host '  (none)'
    } else {
        foreach ($p in $procs) {
            Write-Host "  PID=$($p.ProcessId) Session=$($p.SessionId) Owner=$($p.Owner) Cmd=$($p.CommandLine)"
        }
    }
}

function Write-LogFiles {
    foreach ($logInfo in @(
        @{ Name = 'supervisor.log'; Path = $SupervisorLog },
        @{ Name = 'client.log'; Path = $ClientLog }
    )) {
        Write-Host "--- $($logInfo.Name) ---"
        if (Test-Path -LiteralPath $logInfo.Path) {
            try {
                Get-Content -LiteralPath $logInfo.Path -ErrorAction Stop | ForEach-Object { Write-Host "  $_" }
            } catch {
                Write-Host "  (could not read $($logInfo.Name): $($_.Exception.Message))"
            }
        } else {
            Write-Host '  (file not found)'
        }
    }
}

function Test-HasInteractiveSessionForUser {
    param(
        [string]$UserName,
        [int]$CurrentSessionId
    )
    if ($CurrentSessionId -gt 0) {
        return $true
    }
    $interactiveProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.SessionId -gt 0
    })
    foreach ($p in $interactiveProcs) {
        $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue
        if ($o -and $o.User -and ($o.User -ieq $UserName)) {
            return $true
        }
    }
    return $false
}

$resolvedExe = (Resolve-Path -Path $ExePath).Path
$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$currentSid = $currentIdentity.User.Value
$currentSessionId = (Get-Process -Id $PID).SessionId
Write-Host "Current user: $($currentIdentity.Name), SID: $currentSid, SessionId: $currentSessionId"
Write-Host "Source exe: $resolvedExe"

try {
    # Clean any stale leftovers before starting.
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-LocalUser -Name $StdUserName -ErrorAction SilentlyContinue
    if (Test-Path $TestDir) {
        Remove-Item -Path $TestDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    New-Item -ItemType Directory -Path $TestDir -Force | Out-Null
    Copy-Item -Path $resolvedExe -Destination $TestExe -Force

    $configJson = @{
        server_url              = 'ws://127.0.0.1:9/ws/client'
        device_id               = 'ci-supervisor-smoke'
        auto_update             = $false
        heartbeat_interval_secs = 3
    } | ConvertTo-Json -Depth 4
    Write-Utf8NoBom -Path $TestConfig -Content $configJson

    $action = New-ScheduledTaskAction -Execute $TestExe -Argument "--supervise --user-sid $currentSid --config `"$TestConfig`""
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 0)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

    Write-Host "Starting supervisor task $TaskName..."
    Start-ScheduledTask -TaskName $TaskName

    # 1. Wait up to 20 seconds for a SYSTEM-owned managed client in an interactive session.
    $clientProc = $null
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        $procs = @(Get-SmokeProcesses)
        $clientProc = $procs | Where-Object {
            $_.SessionId -gt 0 -and $_.CommandLine -like '*--managed*' -and $_.Owner -match 'SYSTEM'
        } | Select-Object -First 1
        if ($clientProc) { break }
        Start-Sleep -Milliseconds 500
    }

    Write-Details

    if (-not $clientProc) {
        $hasInteractive = Test-HasInteractiveSessionForUser -UserName $env:USERNAME -CurrentSessionId $currentSessionId
        if (-not $hasInteractive) {
            Write-Host "::warning::Runner has no interactive session for $($currentIdentity.Name) (SID $currentSid); skipping interactive client checks and verifying supervisor stays running in session 0."
            $sup1 = @(Get-SmokeProcesses | Where-Object { $_.SessionId -eq 0 -and $_.CommandLine -like '*--supervise*' })
            if ($sup1.Count -eq 0) {
                throw 'Supervisor process is not running in session 0.'
            }
            Start-Sleep -Seconds 5
            $sup2 = @(Get-SmokeProcesses | Where-Object { $_.SessionId -eq 0 -and $_.CommandLine -like '*--supervise*' })
            if ($sup2.Count -eq 0) {
                throw 'Supervisor process did not stay running in session 0.'
            }
            Write-Host "Supervisor stayed alive (PID=$($sup2[0].ProcessId)). Stopping task..."
            Stop-ScheduledTask -TaskName $TaskName
            $stopDeadline = (Get-Date).AddSeconds(10)
            while ((Get-Date) -lt $stopDeadline) {
                if (@(Get-SmokeProcesses).Count -eq 0) { break }
                Start-Sleep -Milliseconds 500
            }
            Write-Details
            if (@(Get-SmokeProcesses).Count -ne 0) {
                throw 'Supervisor process was still running after stopping the task.'
            }
            return
        }
        throw "No SYSTEM-owned managed client appeared in an interactive session for $currentSid within 20 seconds."
    }

    $targetSessionId = $clientProc.SessionId
    $firstPid = $clientProc.ProcessId
    Write-Host "Found managed client PID=$firstPid in session $targetSessionId owned by $($clientProc.Owner)."

    # 2. Kill the managed client as admin and verify a new one appears within 15 seconds.
    Write-Host "Killing managed client PID=$firstPid as admin..."
    Stop-Process -Id $firstPid -Force

    $respawned = $null
    $respawnDeadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $respawnDeadline) {
        $procs = @(Get-SmokeProcesses)
        $respawned = $procs | Where-Object {
            $_.ProcessId -ne $firstPid -and $_.SessionId -gt 0 -and $_.CommandLine -like '*--managed*' -and $_.Owner -match 'SYSTEM'
        } | Select-Object -First 1
        if ($respawned) { break }
        Start-Sleep -Milliseconds 500
    }

    Write-Details

    if (-not $respawned) {
        throw "Supervisor did not respawn a new SYSTEM-owned managed client within 15 seconds after killing PID=$firstPid."
    }

    $secondPid = $respawned.ProcessId
    Write-Host "Supervisor respawned managed client PID=$secondPid in session $($respawned.SessionId)."

    # 3. Create a fresh local standard user and verify taskkill /F /PID gets Access Denied.
    $securePw = ConvertTo-SecureString -String $StdUserPassword -AsPlainText -Force
    New-LocalUser -Name $StdUserName -Password $securePw -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
    Add-LocalGroupMember -Group 'Users' -Member $StdUserName -ErrorAction SilentlyContinue

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'C:\Windows\System32\taskkill.exe'
    $psi.Arguments = "/F /PID $secondPid"
    $psi.WorkingDirectory = 'C:\Windows\System32'
    $psi.Domain = $env:COMPUTERNAME
    $psi.UserName = $StdUserName
    $psi.Password = $securePw
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    Write-Host "Running taskkill /F /PID $secondPid as standard user $StdUserName..."
    $tkProc = [System.Diagnostics.Process]::Start($psi)
    $stdout = $tkProc.StandardOutput.ReadToEnd()
    $stderr = $tkProc.StandardError.ReadToEnd()
    $tkProc.WaitForExit(15000) | Out-Null

    Write-Host "taskkill exit code: $($tkProc.ExitCode)"
    if ($stdout) { Write-Host "taskkill stdout: $($stdout.Trim())" }
    if ($stderr) { Write-Host "taskkill stderr: $($stderr.Trim())" }

    $combined = "$stdout`n$stderr"
    if ($tkProc.ExitCode -eq 0) {
        throw "Standard user $StdUserName unexpectedly succeeded in running taskkill on PID=$secondPid."
    }
    if ($combined -notmatch 'Access is denied') {
        throw "Expected 'Access is denied' from taskkill as standard user, got: $combined"
    }
    if (-not (Get-Process -Id $secondPid -ErrorAction SilentlyContinue)) {
        throw "Managed client PID=$secondPid died after standard user taskkill."
    }
    Write-Host "Confirmed standard user got Access Denied and PID=$secondPid is still alive."

    # 4. Stop the supervisor task and verify both supervisor and managed client exit.
    Write-Host "Stopping scheduled task $TaskName..."
    Stop-SupervisorAndWait -TimeoutSeconds 10
    Write-Details

    $checkSummary = [System.Collections.Generic.List[string]]::new()
    $checkSummary.Add("Managed SYSTEM client spawn in session $targetSessionId : PROVED")
    $checkSummary.Add("Supervisor respawn after admin kill : PROVED")
    $checkSummary.Add("Standard user taskkill Access Denied : PROVED")
    $checkSummary.Add("Clean shutdown when supervisor stops : PROVED")

    # A session that is already locked or disconnected would make lock checks pass on their own.
    $preLockState = Get-SessionLockState -SessionId $targetSessionId
    if ($preLockState) {
        Write-Host "::warning::Session $targetSessionId was already $preLockState, so neither the offline nor the online lock check proves a real lock on this runner."
        $checkSummary.Add("Offline lock check : SKIPPED (session already $preLockState)")
        $checkSummary.Add("Online lock check : SKIPPED (session already $preLockState)")
        Write-Host '--- Smoke test summary ---'
        foreach ($line in $checkSummary) { Write-Host "  $line" }
        return
    }

    # 5a. Offline lock check (before the online lock check, while session is unlocked).
    #     Write state.json with a far-future curfew covering now next to a config
    #     pointing at the unreachable port ws://127.0.0.1:9/ws/client, start the
    #     supervisor, and require the session to lock or disconnect within 45 seconds.
    $offlineConfigJson = @{
        server_url              = 'ws://127.0.0.1:9/ws/client'
        device_id               = 'ci-supervisor-smoke'
        auto_update             = $false
        heartbeat_interval_secs = 3
    } | ConvertTo-Json -Depth 4
    Write-Utf8NoBom -Path $TestConfig -Content $offlineConfigJson

    $nowUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $curfewFromMs = $nowUtcMs - 60000
    $curfewUntilMs = $nowUtcMs + (7L * 24 * 60 * 60 * 1000)
    $stateJson = @{
        policy = @{
            generatedAt = $curfewFromMs
            expiresAt   = $curfewUntilMs
            locked      = $null
            curfews     = @(
                @{
                    from  = $curfewFromMs
                    until = $curfewUntilMs
                }
            )
            days        = @(
                @{
                    from             = $curfewFromMs
                    until            = $curfewUntilMs
                    remainingSeconds = $null
                }
            )
        }
        pendingDays   = @()
        pendingReport = $null
    } | ConvertTo-Json -Depth 6
    Write-Utf8NoBom -Path $TestState -Content $stateJson

    $offlineLogStart = if (Test-Path -LiteralPath $ClientLog) { @(Get-Content -LiteralPath $ClientLog -ErrorAction SilentlyContinue).Count } else { 0 }

    Write-Host "Starting supervisor task $TaskName for offline lock check (unreachable server + curfew in state.json)..."
    Start-ScheduledTask -TaskName $TaskName

    $offlineLockOutcome = $null
    $offlineDeadline = (Get-Date).AddSeconds(45)
    while ((Get-Date) -lt $offlineDeadline) {
        $offlineLockOutcome = Get-SessionLockState -SessionId $targetSessionId
        if ($offlineLockOutcome) { break }
        Start-Sleep -Milliseconds 500
    }

    Write-Details
    Stop-SupervisorAndWait -TimeoutSeconds 10

    if (-not $offlineLockOutcome) {
        throw "Offline lock check failed: session $targetSessionId did not lock (LogonUI.exe) or disconnect (Disc) within 45 seconds with unreachable server and active curfew in state.json."
    }

    $offlineLogLines = Get-LogLinesSince -Path $ClientLog -StartLine $offlineLogStart
    $offlineLogMatched = @($offlineLogLines | Where-Object { $_ -match 'Offline enforcement: lock due' }).Count -gt 0
    if (-not $offlineLogMatched) {
        throw "Offline lock check failed: session $targetSessionId was $offlineLockOutcome, but client.log has no 'Offline enforcement: lock due' line, so something else locked it."
    }
    Write-Host "Offline lock check passed: session $targetSessionId was $offlineLockOutcome, and client.log shows the offline lock."
    $checkSummary.Add("Offline lock check : PROVED real session lock ($offlineLockOutcome) from the offline schedule")

    Remove-Item -LiteralPath $TestState -Force -ErrorAction SilentlyContinue

    # 5b. Online lock check.
    #     Serve a local WebSocket that answers every heartbeat with shouldLogoffUser=true,
    #     restart the supervisor pointing at it, and confirm session lock (if unlocked)
    #     or online lock enforcement in client.log (if session stayed locked from 5a).
    $tcp = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
    $tcp.Start()
    $lockPort = $tcp.LocalEndpoint.Port
    $tcp.Stop()

    $wsListener = New-Object System.Net.HttpListener
    $wsListener.Prefixes.Add("http://127.0.0.1:$lockPort/ws/client/")
    $wsListener.Start()

    $ackJson = '{"type":"HEARTBEAT_ACK","decision":{"shouldKillApp":false,"shouldLogoffUser":true,"shouldWarn":false,"warningMessage":null,"reason":"SMOKE_TEST_LOCK","remainingAppSeconds":null,"remainingGlobalSeconds":null}}'
    $wsErrDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
    $wsErrLog = Join-Path $wsErrDir 'smoke-ws-errors.log'
    Remove-Item $wsErrLog -Force -ErrorAction SilentlyContinue
    $wsRunspace = [PowerShell]::Create()
    [void]$wsRunspace.AddScript({
        param($listener, $ackText, $errLog)
        $ackBytes = [System.Text.Encoding]::UTF8.GetBytes($ackText)
        $ackSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList (,$ackBytes)
        while ($listener.IsListening) {
            try {
                $ctx = $listener.GetContext()
            } catch {
                break
            }
            if (-not $ctx.Request.IsWebSocketRequest) {
                $ctx.Response.StatusCode = 400
                $ctx.Response.Close()
                continue
            }
            try {
                $wsCtx = $ctx.AcceptWebSocketAsync([NullString]::Value).GetAwaiter().GetResult()
                $ws = $wsCtx.WebSocket
                $buf = New-Object byte[] 8192
                $recvSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList (,$buf)
                while ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open -and $listener.IsListening) {
                    $res = $ws.ReceiveAsync($recvSeg, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
                    if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
                        break
                    }
                    if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Text -and $res.EndOfMessage) {
                        $ws.SendAsync($ackSeg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
                    }
                }
            } catch {
                # Client disconnected, listener stopped, or the handshake failed.
                try { Add-Content -Path $errLog -Value $_.Exception.ToString() } catch {}
                try { $ctx.Response.Abort() } catch {}
            }
        }
    }).AddArgument($wsListener).AddArgument($ackJson).AddArgument($wsErrLog)
    $wsAsync = $wsRunspace.BeginInvoke()

    $lockConfigJson = @{
        server_url              = "ws://127.0.0.1:$lockPort/ws/client"
        device_id               = 'ci-supervisor-smoke'
        auto_update             = $false
        heartbeat_interval_secs = 3
    } | ConvertTo-Json -Depth 4
    Write-Utf8NoBom -Path $TestConfig -Content $lockConfigJson

    $onlinePreLockState = Get-SessionLockState -SessionId $targetSessionId
    $onlineLogStart = if (Test-Path -LiteralPath $ClientLog) { @(Get-Content -LiteralPath $ClientLog -ErrorAction SilentlyContinue).Count } else { 0 }

    Write-Host "Starting supervisor task $TaskName against local lock WebSocket on port $lockPort..."
    Start-ScheduledTask -TaskName $TaskName

    if (-not $onlinePreLockState) {
        $lockOutcome = $null
        $lockDeadline = (Get-Date).AddSeconds(30)
        while ((Get-Date) -lt $lockDeadline) {
            $lockOutcome = Get-SessionLockState -SessionId $targetSessionId
            if ($lockOutcome) { break }
            Start-Sleep -Milliseconds 500
        }

        Write-Details

        if (-not $lockOutcome) {
            throw "Session $targetSessionId did not lock (LogonUI.exe) or disconnect (Disc) within 30 seconds of shouldLogoffUser=true."
        }

        Write-Host "Online lock check passed: session $targetSessionId was $lockOutcome."
        $checkSummary.Add("Online lock check : PROVED real session lock ($lockOutcome)")
    } else {
        Write-Host "Session $targetSessionId remained $onlinePreLockState after the offline lock check (runner cannot unlock); verifying online lock dispatch via client.log."
        $onlineLogMatched = $false
        $lockDeadline = (Get-Date).AddSeconds(30)
        while ((Get-Date) -lt $lockDeadline) {
            $newLines = Get-LogLinesSince -Path $ClientLog -StartLine $onlineLogStart
            if (@($newLines | Where-Object { $_ -match 'Enforcement: Daily limit or curfew reached\. Locking workstation!' }).Count -gt 0) {
                $onlineLogMatched = $true
                break
            }
            Start-Sleep -Milliseconds 500
        }

        Write-Details

        if (-not $onlineLogMatched) {
            throw "Online lock check failed: managed client did not log online lock enforcement within 30 seconds of shouldLogoffUser=true."
        }

        Write-Host "Online lock check passed (log-verified): managed client connected to local WebSocket and logged online lock enforcement."
        $checkSummary.Add("Online lock check : PROVED WebSocket connection and online lock enforcement log (OS lock transition already consumed by offline lock check; runner cannot unlock)")
    }

    Write-Host '--- Smoke test summary ---'
    foreach ($line in $checkSummary) { Write-Host "  $line" }
    Write-Host 'Supervisor smoke test passed.'
} finally {
    if ($wsListener) {
        try { $wsListener.Stop() } catch {}
        try { $wsListener.Close() } catch {}
    }
    if ($wsRunspace) {
        try { $wsRunspace.Stop() } catch {}
        try { $wsRunspace.Dispose() } catch {}
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    foreach ($p in @(Get-SmokeProcesses)) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
    Write-LogFiles
    Remove-LocalUser -Name $StdUserName -ErrorAction SilentlyContinue
    if (Test-Path $TestDir) {
        Remove-Item -Path $TestDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($wsErrLog -and (Test-Path $wsErrLog)) {
        Write-Host '--- lock WebSocket server errors ---'
        Get-Content $wsErrLog | ForEach-Object { Write-Host "  $_" }
    }
    # query.exe and taskkill.exe leave a non-zero exit code behind, which would fail the CI step after a pass.
    $global:LASTEXITCODE = 0
}

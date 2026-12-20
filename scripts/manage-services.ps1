param([ValidateSet('Start','Stop','Restart')][string]$Action = 'Start')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$snowNode = Join-Path $projectRoot 'vendor\snowluma\node.exe'
$bridgeEntry = Join-Path $projectRoot 'service.mjs'
$taskNames = @('Harmonia-Autostart')

function Get-ManagedServiceKind($Process) {
    if ($Process.Name -ne 'node.exe') { return $null }
    if ($Process.ExecutablePath -eq $snowNode -and $Process.CommandLine -match 'index\.mjs') { return 'SnowLuma' }
    if ($Process.CommandLine -match [regex]::Escape($bridgeEntry)) { return 'Bridge' }
    return $null
}
function Get-EnvValue([string]$EnvPath, [string]$Key, [string]$DefaultValue = '') {
    if (!(Test-Path -LiteralPath $EnvPath)) { return $DefaultValue }
    $text = Get-Content -LiteralPath $EnvPath -Raw
    $match = [regex]::Match($text, '(?m)^\s*' + [regex]::Escape($Key) + '\s*=\s*([^\r\n#]*?)\s*(?:#.*)?$')
    if ($match.Success) {
        $value = $match.Groups[1].Value.Trim().Trim('"', "'")
        if ($value) { return $value }
    }
    return $DefaultValue
}
function Get-BridgePort {
    $raw = Get-EnvValue (Join-Path $projectRoot 'config\.env') 'PORT' '8080'
    $port = 0
    if ([int]::TryParse($raw, [ref]$port)) { return $port }
    return 8080
}
function Stop-BotServices {
    foreach ($name in $taskNames) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if ($task) {
            Disable-ScheduledTask -TaskName $name | Out-Null
            Stop-ScheduledTask -TaskName $name
        }
    }
    # Only the old launcher used a relative service.mjs command; identify that process by the authenticated local service identity.
    $legacyPid = $null
    $port = Get-BridgePort
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 5
        if ($health.service -ne 'Harmonia') { throw 'Bridge port belongs to another service; stopping refused.' }
        $candidate = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listener.OwningProcess)
        if ($candidate.Name -ne 'node.exe' -or $candidate.CommandLine -notmatch '(?:^|\s|["\x27])service\.mjs(?:$|\s|["\x27])') {
            if ((Get-ManagedServiceKind $candidate) -ne 'Bridge') { throw 'Bridge process identity mismatch; stopping refused.' }
        }
        $legacyPid = $candidate.ProcessId
    }
    $managed = @(Get-CimInstance Win32_Process | Where-Object { (Get-ManagedServiceKind $_) -or $_.ProcessId -eq $legacyPid })
    # Kill each verified service tree once; never target QQ.exe or other Node applications.
    $managedIds = @($managed | ForEach-Object { $_.ProcessId })
    foreach ($process in $managed) {
        if ($managedIds -contains $process.ParentProcessId) { continue }
        if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) {
            & "$env:SystemRoot\System32\taskkill.exe" /PID $process.ProcessId /T /F | Out-Null
            if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue)) { throw 'A managed service could not be stopped.' }
        }
    }
    $remaining = @(Get-CimInstance Win32_Process | Where-Object { Get-ManagedServiceKind $_ })
    if ($remaining.Count) { throw 'Managed processes remain; check task permissions.' }
    Write-Output 'Stopped Harmonia bridge and SnowLuma. Automatic restart is disabled until start-all.bat runs.'
}
function Wait-LocalPort([int]$Port) {
    for ($attempt=0; $attempt -lt 30; $attempt++) {
        if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { return }
        Start-Sleep -Seconds 1
    }
    throw "Service did not start on port $Port; inspect .cache logs."
}
function Start-BotServices {
    Enable-ScheduledTask -TaskName 'Harmonia-Autostart' | Out-Null
    Start-ScheduledTask -TaskName 'Harmonia-Autostart'
    $port = Get-BridgePort
    Wait-LocalPort $port
    $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 5
    if ($health.service -ne 'Harmonia') { throw 'Bridge port belongs to another service.' }
    Write-Output 'Started SnowLuma and Harmonia. Silent automatic startup/recovery is enabled.'
    Write-Output ('Brain=' + $health.brain + ', ready=' + $health.brainReady + ', QQ=' + $health.qqConnected + ', WeChat=' + $health.wechat)
    if (!$health.qqConnected) { Write-Output 'QQ may still be reconnecting; if login expired, sign into the bot account.' }
}

# Dot-sourcing exposes process selectors for isolated tests without changing service state.
if ($MyInvocation.InvocationName -eq '.') { return }
try {
    Get-ScheduledTask -TaskName 'Harmonia-Autostart' -ErrorAction Stop | Out-Null
    if ($Action -eq 'Stop' -or $Action -eq 'Restart') { Stop-BotServices }
    if ($Action -eq 'Start' -or $Action -eq 'Restart') { Start-BotServices }
} catch {
    Write-Error $_
    exit 1
}

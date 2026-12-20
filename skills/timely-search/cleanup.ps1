param([switch]$Install)
$ErrorActionPreference = 'Stop'
$skillRoot = (Resolve-Path -LiteralPath $PSScriptRoot).ProviderPath

if ($Install) {
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $hiddenRunner = (Resolve-Path -LiteralPath (Join-Path $skillRoot '../../scripts/run-hidden.vbs')).ProviderPath
    $arguments = '//B //NoLogo "' + $hiddenRunner + '" "' + $powershell + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"'
    $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument $arguments -WorkingDirectory $skillRoot
    $trigger = New-ScheduledTaskTrigger -Daily -At '12:00'
    $trigger.StartBoundary = (Get-Date -Format 'yyyy-MM-dd') + 'T12:00:00+08:00'
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName 'Harmonia-TimelySearch-Cleanup' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Empty only the timely-search skill .cache and docs directories daily at 12:00 Beijing time; preserve the directories.' -Force | Out-Null
    Write-Output 'Installed Harmonia-TimelySearch-Cleanup: daily 12:00 Beijing time, hidden.'
    return
}

function Remove-CleanupItem($Item) {
    $absolute = [System.IO.Path]::GetFullPath($Item.FullName)
    if (!$absolute.StartsWith($target + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Cleanup item escaped its target directory.'
    }
    if ($Item.PSIsContainer) {
        # Unlink junctions without traversing their targets.
        if (!($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            foreach ($child in Get-ChildItem -LiteralPath $absolute -Force) { Remove-CleanupItem $child }
        }
        [System.IO.Directory]::Delete($absolute)
    } else {
        Remove-Item -LiteralPath $absolute -Force
    }
}

foreach ($name in @('.cache', 'docs')) {
    $target = Join-Path $skillRoot $name
    if (!(Test-Path -LiteralPath $target)) { continue }
    $directory = Get-Item -LiteralPath $target -Force
    $resolved = (Resolve-Path -LiteralPath $target).ProviderPath
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or [System.IO.Path]::GetDirectoryName($resolved) -ne $skillRoot) {
        throw 'Cleanup target must be a real directory directly inside the skill.'
    }
    foreach ($child in Get-ChildItem -LiteralPath $resolved -Force) { Remove-CleanupItem $child }
}

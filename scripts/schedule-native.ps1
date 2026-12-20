param([ValidateSet('register','remove','inspect')][string]$Action)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$plan = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($plan.id -notmatch '^[0-9a-f-]{36}$' -or $plan.revision -notmatch '^[0-9a-f-]{36}$') { throw 'Invalid plan identity' }
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folderPath = '\HarmoniaPlans'
try { $folder = $service.GetFolder($folderPath) } catch {
    if ($Action -ne 'register') { throw }
    $folder = $service.GetFolder('\').CreateFolder('HarmoniaPlans')
}
$taskName = 'plan-' + $plan.id
if ($Action -eq 'remove') {
    try { $folder.GetTask($taskName) | Out-Null } catch { Write-Output '{"removed":false}'; exit }
    $folder.DeleteTask($taskName, 0)
    Write-Output '{"removed":true}'; exit
}
if ($Action -eq 'inspect') {
    $registered = $folder.GetTask($taskName)
    @{ xml=$registered.Xml; runLevel=$registered.Definition.Principal.RunLevel; logonType=$registered.Definition.Principal.LogonType;
       wakeToRun=$registered.Definition.Settings.WakeToRun; actions=$registered.Definition.Actions.Count } | ConvertTo-Json -Compress
    exit
}
$definition = $service.NewTask(0)
$definition.RegistrationInfo.Description = 'Harmonia notification signal only; no model prompt or arbitrary command in this task.'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$definition.Principal.UserId = $sid
$definition.Principal.LogonType = 3 # Interactive token; never SYSTEM, password or highest privileges.
$definition.Principal.RunLevel = 0
$definition.Settings.Enabled = $true
$definition.Settings.Hidden = $true
$definition.Settings.StartWhenAvailable = $true
$definition.Settings.DisallowStartIfOnBatteries = $false
$definition.Settings.StopIfGoingOnBatteries = $false
$definition.Settings.WakeToRun = $false
$definition.Settings.MultipleInstances = 2
$definition.Settings.ExecutionTimeLimit = 'PT1M'
$definition.Settings.IdleSettings.StopOnIdleEnd = $false
$kind = $plan.trigger.kind
$type = switch ($kind) {
    'once' { 1 } 'interval' { 1 } 'daily' { 2 } 'weekly' { 3 } 'monthly' { 4 } 'monthly_weekday' { 5 }
    'event' { 0 } 'idle' { 6 } 'registration' { 7 } 'boot' { 8 } 'logon' { 9 } 'session' { 11 }
    default { throw 'Unsupported trigger' }
}
$trigger = $definition.Triggers.Create($type)
$trigger.Enabled = $true
$trigger.EndBoundary = ([DateTimeOffset]::Parse($plan.expiresAt)).ToString('yyyy-MM-ddTHH:mm:sszzz')
if ($plan.trigger.at) { $trigger.StartBoundary = ([DateTimeOffset]::Parse($plan.trigger.at)).ToOffset([TimeSpan]::FromHours(8)).ToString('yyyy-MM-ddTHH:mm:sszzz') }
if ($kind -eq 'interval') { $trigger.Repetition.Interval = 'PT' + [int]$plan.trigger.seconds + 'S' }
if ($kind -eq 'daily') { $trigger.DaysInterval = 1 }
if ($kind -eq 'weekly' -or $kind -eq 'monthly_weekday') {
    $mask = 0; foreach ($day in $plan.trigger.weekdays) { $mask = $mask -bor (1 -shl ([int]$day % 7)) }
    $trigger.DaysOfWeek = $mask
    if ($kind -eq 'weekly') { $trigger.WeeksInterval = 1 }
}
if ($kind -eq 'monthly' -or $kind -eq 'monthly_weekday') {
    $mask = 0; foreach ($month in $plan.trigger.months) { $mask = $mask -bor (1 -shl ([int]$month - 1)) }
    $trigger.MonthsOfYear = $mask
}
if ($kind -eq 'monthly') {
    $mask = 0; foreach ($day in $plan.trigger.days) { $mask = $mask -bor (1 -shl ([int]$day - 1)) }
    $trigger.DaysOfMonth = $mask
}
if ($kind -eq 'monthly_weekday') {
    $mask = 0; foreach ($week in $plan.trigger.weeks) { if ($week -eq 5) { $trigger.RunOnLastWeekOfMonth = $true } else { $mask = $mask -bor (1 -shl ([int]$week - 1)) } }
    $trigger.WeeksOfMonth = $mask
}
if ($kind -eq 'logon' -or $kind -eq 'session') { $trigger.UserId = $sid }
if ($kind -eq 'session') {
    $trigger.StateChange = @{ console_connect=1; console_disconnect=2; remote_connect=3; remote_disconnect=4; lock=7; unlock=8 }[$plan.trigger.state]
}
if ($kind -eq 'idle') {
    $definition.Settings.RunOnlyIfIdle = $true
    $definition.Settings.IdleSettings.IdleDuration = 'PT' + [int]$plan.trigger.seconds + 'S'
    $definition.Settings.IdleSettings.WaitTimeout = 'PT24H'
}
if ($kind -eq 'event') {
    # Only structured IDs/providers accepted by the host; never an LLM-supplied XPath/XML query.
    if ($plan.trigger.log -notin @('System','Application','Microsoft-Windows-NetworkProfile/Operational','Microsoft-Windows-TaskScheduler/Operational')) { throw 'Invalid event log' }
    if ($plan.trigger.eventId -lt 1 -or $plan.trigger.eventId -gt 65535 -or ($plan.trigger.provider -and $plan.trigger.provider -notmatch '^[A-Za-z0-9_. -]{1,128}$')) { throw 'Invalid event filter' }
    $query = '*[System[EventID=' + [int]$plan.trigger.eventId
    if ($plan.trigger.provider) { $query += " and Provider[@Name='" + $plan.trigger.provider + "']" }
    $query += ']]'
    $log = [Security.SecurityElement]::Escape($plan.trigger.log)
    $trigger.Subscription = '<QueryList><Query Id="0" Path="' + $log + '"><Select Path="' + $log + '">' + [Security.SecurityElement]::Escape($query) + '</Select></Query></QueryList>'
}
$projectRoot = Split-Path $PSScriptRoot -Parent
$emitScript = Join-Path $PSScriptRoot 'schedule-signal.mjs'
if (!(Test-Path -LiteralPath $plan.node -PathType Leaf) -or $plan.node -notmatch '\\node.exe$') { throw 'Invalid node executable' }
$exec = $definition.Actions.Create(0)
$exec.Path = Join-Path $env:SystemRoot 'System32\wscript.exe'
$exec.Arguments = '"' + (Join-Path $PSScriptRoot 'run-hidden.vbs') + '" "' + $plan.node + '" "' + $emitScript + '" "' + $plan.id + '" "' + $plan.revision + '"'
$exec.WorkingDirectory = $projectRoot
$folder.RegisterTaskDefinition($taskName, $definition, 6, $sid, $null, 3) | Out-Null
Write-Output '{"registered":true}'

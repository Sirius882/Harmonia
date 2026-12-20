$ErrorActionPreference = 'Stop'
$runtime = Join-Path (Split-Path $PSScriptRoot -Parent) 'runtime'
$file = Join-Path $runtime 'timely-search-registration.json'
if (!(Test-Path -LiteralPath $file)) {
    [System.IO.Directory]::CreateDirectory($runtime) | Out-Null
    $request = @{ state = 'requested'; id = [guid]::NewGuid().ToString() } | ConvertTo-Json
    [System.IO.File]::WriteAllText($file, $request, (New-Object System.Text.UTF8Encoding($false)))
}
if (Get-ScheduledTask -TaskName 'Harmonia-TimelySearch' -ErrorAction SilentlyContinue) {
    Disable-ScheduledTask -TaskName 'Harmonia-TimelySearch' | Out-Null
}
Write-Output 'Requested bot-managed timely-search plans at 08:00 and 20:00; restart the bridge to enroll. The Windows cleanup task is unchanged.'

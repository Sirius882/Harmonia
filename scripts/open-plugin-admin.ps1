param([Parameter(Mandatory=$true)][ValidateSet('overview','wake','memory','stickers','topics','contacts','group-reply')][string]$Tab)
$ErrorActionPreference = 'Stop'
$tokenPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'runtime/plugin-admin.token'
try {
    $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
    if ($token -notmatch '^[0-9a-f]{64}$') { throw 'Plugin manager is unavailable' }
    $port = & node --input-type=module -e "import { loadConfig } from './Harmonia/lib/config.mjs'; console.log(loadConfig().port)"
    if ($LASTEXITCODE -or $port -notmatch '^\d+$') { throw 'Could not find the Harmonia port' }
    $base = "http://127.0.0.1:$port/console"
    Invoke-WebRequest -Uri $base -UseBasicParsing -TimeoutSec 3 | Out-Null
    Start-Process -FilePath "${base}?tab=$Tab#$token"
} catch {
    Write-Error 'Start Harmonia and open this launcher again.' -ErrorAction Continue
    exit 1
}

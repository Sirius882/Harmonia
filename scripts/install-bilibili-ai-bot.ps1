$ErrorActionPreference = 'Stop'
$app = Split-Path $PSScriptRoot -Parent
$asset = (Get-Content -LiteralPath (Join-Path $app 'vendor-sources.json') -Raw | ConvertFrom-Json).bilibiliAiBot
if ($asset.destination -cne 'bilibili-ai-bot') { throw 'Unexpected Bilibili AI Bot destination' }
$destination = Join-Path $app 'vendor/bilibili-ai-bot'
if (!(Test-Path -LiteralPath $destination)) {
    $staging = Join-Path (Split-Path $app -Parent) ('.cache/bilibili-ai-bot/install-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    & git -C $staging init --quiet
    if ($LASTEXITCODE) { throw 'Could not initialize Bilibili AI Bot source' }
    & git -C $staging fetch --depth 1 $asset.repository $asset.revision
    if ($LASTEXITCODE) { throw 'Could not fetch Bilibili AI Bot' }
    & git -C $staging checkout --quiet --detach $asset.revision
    if ($LASTEXITCODE) { throw 'Could not check out the pinned Bilibili AI Bot revision' }
    New-Item -ItemType Directory -Path (Split-Path $destination -Parent) -Force | Out-Null
    Move-Item -LiteralPath (Resolve-Path -LiteralPath $staging).Path -Destination $destination
}
$revision = & git -C $destination rev-parse HEAD
if ($LASTEXITCODE -or $revision -ne $asset.revision -or !(Test-Path -LiteralPath (Join-Path $destination 'LICENSE'))) {
    throw 'Existing Bilibili AI Bot checkout does not match vendor-sources.json'
}
$venv = Join-Path $app 'vendor/bilibili-ai-bot-python'
$python = Join-Path $venv 'Scripts/python.exe'
if (!(Test-Path -LiteralPath $python)) {
    & python -m venv $venv
    if ($LASTEXITCODE) { throw 'Could not create the BiliBot Python environment' }
}
$cache = Join-Path (Split-Path $app -Parent) '.cache/bilibili-ai-bot/pip'
& $python -m pip install --disable-pip-version-check --index-url https://pypi.org/simple --cache-dir $cache -r (Join-Path $destination 'requirements.txt') 'pydantic>=2,<3'
if ($LASTEXITCODE) { throw 'Could not install the BiliBot runtime dependencies' }
& $python -B (Join-Path $PSScriptRoot 'port-bilibot.py')
if ($LASTEXITCODE) { throw 'The pinned BiliBot code could not be ported' }
Write-Output "Bilibili AI Bot $($asset.version) installed. Harmonia hosts the BiliBot core and uses Antigravity CLI for inference."

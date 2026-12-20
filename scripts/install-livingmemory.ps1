$ErrorActionPreference = 'Stop'
$app = Split-Path $PSScriptRoot -Parent
$workspace = Split-Path $app -Parent
$cache = Join-Path $workspace '.cache/livingmemory'
$vendor = Join-Path $app 'vendor'
$manifest = (Get-Content (Join-Path $app 'vendor-sources.json') -Raw | ConvertFrom-Json).livingMemory
New-Item -ItemType Directory -Force $cache,$vendor | Out-Null

function Get-VerifiedAsset($Asset, [string]$Name) {
    $target = Join-Path $cache $Name
    if (!(Test-Path -LiteralPath $target) -or (Get-FileHash -LiteralPath $target).Hash -ne $Asset.sha256) {
        & curl.exe --ssl-revoke-best-effort -fLsS --retry 2 --max-time 180 $Asset.url -o $target
        if ($LASTEXITCODE) { throw "Download failed: $Name" }
    }
    if ((Get-FileHash -LiteralPath $target).Hash -ne $Asset.sha256) { throw "Hash mismatch: $Name" }
    return $target
}

foreach ($asset in @($manifest.engine, $manifest.astrBotStorage)) {
    $destination = Join-Path $vendor $asset.destination
    $versionFile = Join-Path $destination '.harmonia-version'
    if (Test-Path -LiteralPath $versionFile) {
        if ((Get-Content -LiteralPath $versionFile -Raw).Trim() -ne $asset.version) { throw "Version mismatch: $($asset.destination)" }
        continue
    }
    $archive = Get-VerifiedAsset $asset ($asset.destination + '.zip')
    $staging = Join-Path $cache ($asset.destination + '-extract')
    Expand-Archive -LiteralPath $archive -DestinationPath $staging -Force
    $source = Join-Path $staging $asset.archiveRoot
    New-Item -ItemType Directory -Force $destination | Out-Null
    Copy-Item -Path (Join-Path $source '*') -Destination $destination -Recurse -Force
    Set-Content -LiteralPath $versionFile -Value $asset.version -Encoding ascii
}
$modelDir = Join-Path $vendor 'livingmemory-model'
New-Item -ItemType Directory -Force $modelDir | Out-Null
foreach ($item in $manifest.embedding.files.PSObject.Properties) {
    $destination = Join-Path $modelDir $item.Name
    if ((Test-Path -LiteralPath $destination) -and (Get-FileHash -LiteralPath $destination).Hash -eq $item.Value) { continue }
    $asset = @{ url = "$($manifest.embedding.downloadRoot)/$($item.Name)"; sha256 = $item.Value }
    Copy-Item -LiteralPath (Get-VerifiedAsset $asset $item.Name) -Destination $destination -Force
}
$venv = Join-Path $vendor 'livingmemory-python'
$pythonPath = Join-Path $venv 'Scripts/python.exe'
if (!(Test-Path -LiteralPath $pythonPath)) {
    & python -m venv $venv
    if ($LASTEXITCODE) { throw 'Could not create the LivingMemory Python environment' }
}
& $pythonPath -m pip install --disable-pip-version-check --cache-dir (Join-Path $cache 'pip') `
    -i https://pypi.mirrors.ustc.edu.cn/simple `
    -r (Join-Path $PSScriptRoot 'livingmemory-requirements.txt')
if ($LASTEXITCODE) { throw 'Could not install LivingMemory Python requirements' }
Write-Output 'LivingMemory engine, AstrBot storage components and local embeddings installed.'

param(
  [string]$Version,
  [string]$Registry,
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$npmDir = Join-Path $root 'npm'
$mainManifest = Join-Path $npmDir 'piwright\package.json'

if (-not $Version) {
  $Version = (Get-Content -Raw -Encoding UTF8 $mainManifest | ConvertFrom-Json).version
}

$hostKey = (& node -p "process.platform + '-' + process.arch").Trim()
if ($LASTEXITCODE -ne 0 -or -not $hostKey) {
  throw 'failed to resolve the host platform key'
}

if (-not $SkipBuild) {
  Push-Location (Join-Path $root 'ui')
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'ui build failed' }
  } finally { Pop-Location }

  Push-Location $root
  try {
    & cargo build --release -p piwright-desktop --features custom-protocol
    if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
  } finally { Pop-Location }
}

$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'target' }
$binaryName = if ($env:OS -eq 'Windows_NT') { 'piwright-desktop.exe' } else { 'piwright-desktop' }
$binary = Join-Path $targetDir "release\$binaryName"
if (-not (Test-Path $binary)) { throw "release binary not found: $binary" }

$packRoot = Join-Path $root 'tmp\npm-pack'
$stage = Join-Path $packRoot 'stage'
$dist = Join-Path $packRoot 'dist'

if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$mainStage = Join-Path $stage 'piwright'
New-Item -ItemType Directory -Force -Path (Join-Path $mainStage 'ui') | Out-Null
Copy-Item $mainManifest (Join-Path $mainStage 'package.json')
Copy-Item -Recurse (Join-Path $npmDir 'piwright\bin') (Join-Path $mainStage 'bin')
Copy-Item -Recurse (Join-Path $root 'ui\dist') (Join-Path $mainStage 'ui\dist')

$coreName = "core-$hostKey"
$coreStage = Join-Path $stage $coreName
New-Item -ItemType Directory -Force -Path (Join-Path $coreStage 'bin') | Out-Null
Copy-Item (Join-Path $npmDir "$coreName\package.json") (Join-Path $coreStage 'package.json')
Copy-Item (Join-Path $npmDir "$coreName\README.md") (Join-Path $coreStage 'README.md')
Copy-Item $binary (Join-Path $coreStage "bin\$binaryName")

$utf8 = [Text.UTF8Encoding]::new($false)

$readmeSrc = Join-Path $npmDir 'piwright\README.md'
if (-not (Test-Path $readmeSrc)) { throw "missing $readmeSrc" }
$readme = (Get-Content -Raw -Encoding UTF8 $readmeSrc).Replace("`r`n", "`n")
$licenseMarker = "`n## License`n"
if (-not $readme.Contains($licenseMarker)) { throw "$readmeSrc has no License section" }
$changelogLines = (Get-Content -Raw -Encoding UTF8 (Join-Path $root 'CHANGELOG.md')) -split "`r?`n"
$start = -1
for ($i = 0; $i -lt $changelogLines.Count; $i++) {
  if ($changelogLines[$i] -match '^##\s' -and $changelogLines[$i].Contains($Version)) { $start = $i; break }
}
if ($start -lt 0) { throw "CHANGELOG.md has no section for $Version" }
$end = $changelogLines.Count
for ($i = $start + 1; $i -lt $changelogLines.Count; $i++) {
  if ($changelogLines[$i] -match '^##\s') { $end = $i; break }
}
$notesBody = ($changelogLines[($start + 1)..($end - 1)] -join "`n").Trim()
[IO.File]::WriteAllText(
  (Join-Path $mainStage 'README.md'),
  $readme.Replace($licenseMarker, "`n## Changes in $Version`n`n$notesBody`n`n## License`n"),
  $utf8
)

$mainJson = Get-Content -Raw -Encoding UTF8 (Join-Path $mainStage 'package.json') | ConvertFrom-Json
$mainJson.version = $Version
foreach ($dep in $mainJson.optionalDependencies.PSObject.Properties) { $dep.Value = $Version }
[IO.File]::WriteAllText((Join-Path $mainStage 'package.json'), ($mainJson | ConvertTo-Json -Depth 10), $utf8)

$coreJson = Get-Content -Raw -Encoding UTF8 (Join-Path $coreStage 'package.json') | ConvertFrom-Json
$coreJson.version = $Version
[IO.File]::WriteAllText((Join-Path $coreStage 'package.json'), ($coreJson | ConvertTo-Json -Depth 10), $utf8)

foreach ($dir in @($mainStage, $coreStage)) {
  & npm.cmd pack $dir --pack-destination $dist
  if ($LASTEXITCODE -ne 0) { throw "npm pack failed for $dir" }
}

$tarballs = @(Get-ChildItem -Path $dist -Filter '*.tgz' | Sort-Object Name | ForEach-Object { $_.FullName })

if ($Registry) {
  foreach ($tarball in $tarballs) {
    & npm.cmd publish $tarball --registry $Registry
    if ($LASTEXITCODE -ne 0) { throw "npm publish failed for $tarball" }
  }
}

Write-Host 'tarballs:'
$tarballs | ForEach-Object { Write-Host "  $_" }
Write-Host "packed only the host platform package ($coreName); other platforms come from the CI matrix (card c-757291f7)"

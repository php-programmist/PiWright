param(
  [switch]$WhatIf,
  [int]$IncrementalThresholdMB = 8192,
  [int]$BuildAgeDays = 7,
  [int]$SmokeAgeDays = 7
)

$ErrorActionPreference = 'Stop'

if (Get-Process cargo, rustc -ErrorAction SilentlyContinue) {
  Write-Host 'clean: cargo/rustc running, skip'
  exit 0
}

function Get-SizeMB([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return 0 }
  $sum = (Get-ChildItem -LiteralPath $Path -Recurse -File -Force -ErrorAction SilentlyContinue |
    Measure-Object Length -Sum).Sum
  [math]::Round($sum / 1MB, 1)
}

function Remove-Tree([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $mb = Get-SizeMB $Path
  if ($WhatIf) { Write-Host "[whatif] $Path ($mb MB)"; return }
  Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "clean: removed $Path ($mb MB)"
}

$roots = @((Resolve-Path (Join-Path $PSScriptRoot '..\target') -ErrorAction SilentlyContinue).Path)
if ($env:CARGO_TARGET_DIR) { $roots += $env:CARGO_TARGET_DIR }
$roots += Get-ChildItem 'D:\' -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object {
    $_.Name -like 'pwr-*' -and (
      (Test-Path (Join-Path $_.FullName 'debug')) -or (Test-Path (Join-Path $_.FullName 'release'))
    )
  } |
  ForEach-Object FullName
$roots = $roots | Where-Object { $_ } | Select-Object -Unique

foreach ($root in $roots) {
  foreach ($profile in 'debug', 'release') {
    $profileDir = Join-Path $root $profile
    if (-not (Test-Path -LiteralPath $profileDir)) { continue }

    $buildDir = Join-Path $profileDir 'build'
    if (Test-Path -LiteralPath $buildDir) {
      $buildCutoff = (Get-Date).AddDays(-$BuildAgeDays)
      Get-ChildItem -LiteralPath $buildDir -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object {
        Get-ChildItem -LiteralPath $_.FullName -Directory -Force -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending |
          Select-Object -Skip 1 |
          Where-Object { $_.LastWriteTime -lt $buildCutoff } |
          ForEach-Object { Remove-Tree $_.FullName }
      }
    }

    $inc = Join-Path $profileDir 'incremental'
    if ((Get-SizeMB $inc) -gt $IncrementalThresholdMB) { Remove-Tree $inc }
  }
}

$cutoff = (Get-Date).AddDays(-$SmokeAgeDays)
Get-ChildItem 'D:\tmp' -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like 'pwr-*' -and $_.LastWriteTime -lt $cutoff } |
  ForEach-Object { Remove-Tree $_.FullName }

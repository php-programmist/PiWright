$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
$env:CARGO_TARGET_DIR = "D:\pwr-td"
& (Join-Path $PSScriptRoot 'clean.ps1')
Set-Location (Join-Path $PSScriptRoot '..\apps\desktop')
npx --yes @tauri-apps/cli@2 build
Write-Host "bundle: $env:CARGO_TARGET_DIR\release\bundle\nsis"

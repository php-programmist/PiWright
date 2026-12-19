$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
Set-Location (Join-Path $PSScriptRoot '..\apps\desktop')
npx --yes @tauri-apps/cli@2 dev

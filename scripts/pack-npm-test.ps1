param(
  [switch]$SkipPack,
  [int]$RegistryPort = 4873,
  [int]$HeadlessPort = 7712
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$packRoot = Join-Path $root 'tmp\npm-pack'
$dist = Join-Path $packRoot 'dist'
$smoke = Join-Path $root 'tmp\npm-smoke'
$smokeData = Join-Path $root 'tmp\npm-smoke-data'
$registryUrl = "http://127.0.0.1:$RegistryPort"

$script:failures = New-Object System.Collections.Generic.List[string]

function Check($ok, $message) {
  if ($ok) {
    Write-Host "PASS $message"
    return
  }
  Write-Host "FAIL $message"
  $script:failures.Add($message)
}

$verdaccio = $null
$headless = $null

try {
  if (-not $SkipPack) {
    & (Join-Path $PSScriptRoot 'pack-npm.ps1')
  }

  New-Item -ItemType Directory -Force -Path $packRoot | Out-Null

  $storage = Join-Path $packRoot 'verdaccio-storage'
  if (Test-Path $storage) { Remove-Item -Recurse -Force $storage }

  $config = Join-Path $packRoot 'verdaccio.yaml'
  $yaml = @"
storage: ./verdaccio-storage
listen: 127.0.0.1:$RegistryPort
max_body_size: 200mb
auth:
  htpasswd:
    file: ./verdaccio-storage/htpasswd
    max_users: 1000
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  '**':
    access: `$all
    publish: `$all
    proxy: npmjs
"@
  [IO.File]::WriteAllText($config, $yaml, [Text.UTF8Encoding]::new($false))

  $verdaccioOut = Join-Path $packRoot 'verdaccio.log'
  $verdaccioErr = Join-Path $packRoot 'verdaccio.err.log'
  $verdaccio = Start-Process -FilePath 'npx.cmd' `
    -ArgumentList @('--yes', 'verdaccio@7', '--config', $config, '--listen', "127.0.0.1:$RegistryPort") `
    -WorkingDirectory $packRoot `
    -RedirectStandardOutput $verdaccioOut -RedirectStandardError $verdaccioErr `
    -WindowStyle Hidden -PassThru

  $deadline = (Get-Date).AddSeconds(90)
  $registryUp = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $ping = Invoke-WebRequest -UseBasicParsing -Uri "$registryUrl/-/ping" -TimeoutSec 5
      if ($ping.StatusCode -eq 200) { $registryUp = $true; break }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  Check $registryUp "verdaccio answers on $registryUrl"

  $userJson = Join-Path $packRoot 'user.json'
  [IO.File]::WriteAllText($userJson, '{"name":"smoke","password":"smoke-pass-123","email":"smoke@example.com","type":"user"}', [Text.UTF8Encoding]::new($false))
  $auth = (& curl.exe -s -X PUT "$registryUrl/-/user/org.couchdb.user:smoke" -H 'content-type: application/json' --data-binary "@$userJson") -join "`n"
  $token = $null
  if ($auth -match '"token"\s*:\s*"([^"]+)"') { $token = $Matches[1] }
  Check ($null -ne $token) 'verdaccio user created'

  $npmrc = Join-Path $root 'tmp\npm-pack-auth.npmrc'
  [IO.File]::WriteAllText($npmrc, "registry=$registryUrl/`n//127.0.0.1:$RegistryPort/:_authToken=$token`n", [Text.UTF8Encoding]::new($false))

  $tarballs = @(Get-ChildItem -Path $dist -Filter '*.tgz' -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object { $_.FullName })
  Check ($tarballs.Count -gt 0) 'tarballs present in tmp/npm-pack/dist'

  foreach ($tarball in $tarballs) {
    & npm.cmd publish $tarball --registry $registryUrl --userconfig $npmrc
    Check ($LASTEXITCODE -eq 0) "publish $(Split-Path -Leaf $tarball)"
  }

  if (Test-Path $smoke) { Remove-Item -Recurse -Force $smoke }
  New-Item -ItemType Directory -Force -Path $smoke | Out-Null
  [IO.File]::WriteAllText((Join-Path $smoke 'package.json'), '{"name":"npm-smoke","private":true,"version":"0.0.0"}', [Text.UTF8Encoding]::new($false))

  Push-Location $smoke
  try {
    & npm.cmd i piwright-server --registry $registryUrl --userconfig $npmrc --no-audit --no-fund
    Check ($LASTEXITCODE -eq 0) 'npm i piwright-server'
  } finally { Pop-Location }

  $hostKey = (& node -p "process.platform + '-' + process.arch").Trim()
  $windows = $env:OS -eq 'Windows_NT'
  $binaryName = if ($windows) { 'piwright-desktop.exe' } else { 'piwright-desktop' }
  $modules = Join-Path $smoke 'node_modules'

  Check (Test-Path (Join-Path $modules 'piwright-server\bin\piwright.js')) 'launcher installed'
  Check (Test-Path (Join-Path $modules "@php-programmist\core-$hostKey\bin\$binaryName")) 'platform binary installed'
  Check (Test-Path (Join-Path $modules '@earendil-works\pi-coding-agent')) 'pi dependency installed'
  $piShim = if ($windows) { Join-Path $modules '.bin\pi.cmd' } else { Join-Path $modules '.bin\pi' }
  Check (Test-Path $piShim) 'pi bin shim installed'

  $log = Join-Path $root 'tmp\npm-smoke-headless.log'
  $logErr = Join-Path $root 'tmp\npm-smoke-headless.err.log'
  foreach ($file in @($log, $logErr)) {
    if (Test-Path $file) { Remove-Item -Force $file }
  }
  if (Test-Path $smokeData) { Remove-Item -Recurse -Force $smokeData }

  $launcher = Join-Path $modules 'piwright-server\bin\piwright.js'
  $headless = Start-Process -FilePath 'node' `
    -ArgumentList @($launcher, '--port', "$HeadlessPort", '--user-data', $smokeData) `
    -WorkingDirectory $smoke `
    -RedirectStandardOutput $log -RedirectStandardError $logErr `
    -WindowStyle Hidden -PassThru

  $secret = $null
  $deadline = (Get-Date).AddSeconds(40)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path $log) {
      try {
        $text = Get-Content -Raw -Encoding UTF8 $log
        if ($text -match "PiWright headless: http://127\.0\.0\.1:$HeadlessPort/\?s=(\S+)") {
          $secret = $Matches[1]
          break
        }
      } catch {}
    }
    Start-Sleep -Milliseconds 500
  }
  Check ($null -ne $secret) 'headless url printed'

  if ($secret) {
    $login = (& curl.exe -s -i "http://127.0.0.1:$HeadlessPort/?s=$secret") -join "`n"
    Check ($login -match '(?m)^HTTP/1\.1 303') 'secret url answers 303'
    Check ($login -match "Set-Cookie: pi_remote=$([regex]::Escape($secret))") 'secret url sets pi_remote cookie'

    $page = (& curl.exe -s -b "pi_remote=$secret" "http://127.0.0.1:$HeadlessPort/") -join "`n"
    Check ($page -match 'id="root"') 'SPA html served with cookie'
  }
} finally {
  foreach ($process in @($headless, $verdaccio)) {
    if ($process -and -not $process.HasExited) {
      & cmd /c "taskkill /PID $($process.Id) /T /F" | Out-Null
    }
  }
}

if ($script:failures.Count -eq 0) {
  Write-Host 'PASS: npm pack smoke'
  exit 0
}

Write-Host "FAIL: $($script:failures.Count) check(s) failed"
$script:failures | ForEach-Object { Write-Host "  - $_" }
exit 1

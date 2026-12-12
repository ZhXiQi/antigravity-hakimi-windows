<#
.SYNOPSIS
  Quickly replace or restore the icon of an installed 哈基米 (Windows) instance.
#>

[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$Icon = "",
  [string]$AppDir = "",
  [switch]$RawIcon,
  [switch]$Restore,
  [switch]$Restart
)

$ErrorActionPreference = "Stop"
$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = if ($AppDir) { [System.IO.Path]::GetFullPath($AppDir) } else { Join-Path $env:LOCALAPPDATA "AntigravityHakimi" }

$normTargetCheck = $TargetDir.Replace('\', '/').TrimEnd('/').ToLowerInvariant()
if (
  $normTargetCheck -match '(^|/)programs/antigravity(\.orig)?(/|$)' -or
  $normTargetCheck -match '(^|/)program files( \(x86\))?/antigravity(\.orig)?(/|$)' -or
  $normTargetCheck -match '(^|/)appdata/local/antigravity(\.orig)?(/|$)' -or
  $normTargetCheck -match '(^|/)antigravity(\.app)?\.orig(/|$)'
) {
  throw "Refusing to modify official Antigravity path: $TargetDir"
}

if ($Restore) {
  Write-Host "[set-hakimi-icon] Restoring official default icon..." -ForegroundColor Cyan
  $code = "const m = require('./payload/dist/hakimi-icon-manager'); m.restoreDefaultIcon({ appDir: process.env.HAKIMI_ICON_APP_DIR }).then(r => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1); });"
  $env:HAKIMI_ICON_APP_DIR = $TargetDir
  Push-Location $ScriptRoot
  try { & node -e $code } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  if (-not $Icon) {
    Write-Host "Usage: .\set-hakimi-icon.ps1 <image_path> [-RawIcon] [-Restart] | .\set-hakimi-icon.ps1 -Restore [-Restart]"
    exit 2
  }
  Write-Host "[set-hakimi-icon] Applying custom icon: $Icon" -ForegroundColor Cyan
  $code = "const m = require('./payload/dist/hakimi-icon-manager'); m.applyCustomIcon({ filePath: process.env.HAKIMI_ICON_SRC, appDir: process.env.HAKIMI_ICON_APP_DIR, rawIcon: process.env.HAKIMI_ICON_RAW === '1' }).then(r => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1); });"
  $env:HAKIMI_ICON_SRC = [System.IO.Path]::GetFullPath($Icon)
  $env:HAKIMI_ICON_APP_DIR = $TargetDir
  $env:HAKIMI_ICON_RAW = if ($RawIcon) { "1" } else { "0" }
  Push-Location $ScriptRoot
  try { & node -e $code } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($Restart) {
  $normTarget = $TargetDir.ToLowerInvariant()
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normTarget)
  } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 600
  $exe = Join-Path $TargetDir "Antigravity.exe"
  if (Test-Path -LiteralPath $exe) {
    Start-Process -FilePath $exe -WorkingDirectory $TargetDir
  }
}

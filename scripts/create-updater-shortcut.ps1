<#
.SYNOPSIS
  Create a Windows Desktop shortcut ("更新哈基米.lnk") with an icon pointing to install-hakimi.bat.
#>

[CmdletBinding()]
param(
  [string]$Name = "更新哈基米",
  [string]$IconPath = "",
  [string]$ExtraArgs = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BatPath = Join-Path $RepoRoot "install-hakimi.bat"
if (-not (Test-Path -LiteralPath $BatPath)) {
  throw "install-hakimi.bat not found at: $BatPath"
}

$HakimiDir = Join-Path $env:LOCALAPPDATA "AntigravityHakimi"
$CustomIco = Join-Path $HakimiDir "resources\hakimi-icon.ico"
$HakimiExe = Join-Path $HakimiDir "Antigravity.exe"

if ($IconPath -and (Test-Path -LiteralPath $IconPath)) {
  $IconLoc = "$([System.IO.Path]::GetFullPath($IconPath)),0"
} elseif (Test-Path -LiteralPath $CustomIco) {
  $IconLoc = "$CustomIco,0"
} elseif (Test-Path -LiteralPath $HakimiExe) {
  $IconLoc = "$HakimiExe,0"
} else {
  $IconLoc = "$env:SystemRoot\System32\shell32.dll,238"
}

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$LnkPath = Join-Path $DesktopDir "$Name.lnk"

$Wsh = New-Object -ComObject WScript.Shell
$Sc = $Wsh.CreateShortcut($LnkPath)
$Sc.TargetPath = $BatPath
if ($ExtraArgs) { $Sc.Arguments = $ExtraArgs }
$Sc.WorkingDirectory = $RepoRoot
$Sc.IconLocation = $IconLoc
$Sc.Description = "一键构建/更新 哈基米 (Windows)"
$Sc.Save()

Write-Host "[shortcut] Created: $LnkPath (icon: $IconLoc)" -ForegroundColor Green
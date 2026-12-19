<#
.SYNOPSIS
  Build and install standalone 哈基米 (Windows) from a read-only official Antigravity installation.

.DESCRIPTION
  - Strictly keeps official Antigravity (%LOCALAPPDATA%\Programs\Antigravity, C:\Program Files\Antigravity, .orig) read-only.
  - Copies into an isolated staging directory, applies PE64 (x64/ARM64) adaptive region unlock,
    repacks resources\app.asar with Simplified Chinese localization, Context Meter, quota card,
    Windows Credential Manager multi-account switcher, PowerShell code runner, Explorer file menu,
    and Remote SSH auto-unlock, synchronizes Electron Fuse/ASAR integrity on Antigravity.exe,
    atomically installs to %LOCALAPPDATA%\AntigravityHakimi, creates Desktop & Start Menu shortcuts,
    and optionally unlocks agy.exe CLI.
#>

[CmdletBinding()]
param(
  [switch]$StageOnly,
  [switch]$Local,
  [switch]$FetchLatest,
  [string]$From = "",
  [string]$AppDir = "",
  [string]$Icon = "",
  [switch]$RawIcon,
  [switch]$DefaultIcon,
  [switch]$NoRestart,
  [switch]$NoCli,
  [switch]$NoOverwrite,
  [switch]$NoShortcut,
  [switch]$AllowMissingGate,
  [switch]$CliOnly,
  [string]$CliBin = "",
  [ValidateSet("zh-CN", "en")]
  [string]$ClientLang = "zh-CN",
  [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
  Write-Host @"
build-hakimi.ps1 [Options]
  -StageOnly              Stage and verify in %TEMP% without modifying target dir or user config
  -Local                  Use local read-only official Antigravity installation (default)
  -FetchLatest            Download, SHA-512 & Authenticode verify latest official package (single-slot cache; falls back to local if offline)
  -From <path>            Explicit read-only official Antigravity installation directory
  -AppDir <path>          Output directory (default: %LOCALAPPDATA%\AntigravityHakimi; never official path)
  -Icon <path>            Custom icon image (PNG/JPG/BMP/GIF/ICO)
  -RawIcon                Disable automatic rounded-rect mask when using -Icon
  -DefaultIcon            Restore official default icon when overwriting an existing installation
  -NoRestart              Do not stop/restart or launch 哈基米 after build
  -NoCli                  Skip best-effort agy.exe CLI region unlock
  -NoOverwrite            Fail if -AppDir already exists
  -NoShortcut             Skip creating Desktop / Start Menu shortcuts
  -AllowMissingGate       Continue installing desktop enhancements even if PE64 region unlock fails to match
  -CliOnly                Only unlock agy.exe CLI (skip desktop build)
  -CliBin <path>          Explicit agy.exe path
  -ClientLang <zh-CN|en>  Initial UI language (default: zh-CN)
"@
  exit 0
}

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "Node.js (>= 22.4.0) is required. Please install Node.js and ensure 'node' is in PATH."
}

# Ensure shared cross-platform modules are synced (standalone-safe)
& node (Join-Path $ScriptRoot "scripts\sync-shared.js") --allow-standalone --quiet
if ($LASTEXITCODE -ne 0) { throw "Failed to verify/sync shared modules." }

if ($CliOnly) {
  Write-Host "[build-hakimi] Running agy.exe CLI region unlock only..." -ForegroundColor Cyan
  $cliArgs = @((Join-Path $ScriptRoot "scripts\cli-unlock.js"), "--apply")
  if ($CliBin) { $cliArgs += @("--binary", $CliBin) }
  & node @cliArgs
  exit $LASTEXITCODE
}

function Test-IsOfficialAntigravityPath([string]$CandidatePath) {
  if (-not $CandidatePath) { return $false }
  $pathsToCheck = @([System.IO.Path]::GetFullPath($CandidatePath))
  try {
    $item = Get-Item -LiteralPath $CandidatePath -Force -ErrorAction SilentlyContinue
    if ($item -and $item.Target) {
      foreach ($t in @($item.Target)) {
        if ($t) { $pathsToCheck += [System.IO.Path]::GetFullPath($t) }
      }
    }
  } catch {}
  foreach ($p in $pathsToCheck) {
    $norm = $p.Replace('\', '/').TrimEnd('/').ToLowerInvariant()
    if ($norm -match '(^|/)programs/antigravity(\.orig)?(/|$)') { return $true }
    if ($norm -match '(^|/)program files( \(x86\))?/antigravity(\.orig)?(/|$)') { return $true }
    if ($norm -match '(^|/)appdata/local/antigravity(\.orig)?(/|$)') { return $true }
    if ($norm -match '(^|/)antigravity(\.app)?\.orig(/|$)') { return $true }
  }
  return $false
}

function Find-OfficialSourceDir([string]$ExplicitDir) {
  $candidates = @()
  if ($ExplicitDir) { $candidates += $ExplicitDir }
  $candidates += @(
    (Join-Path $env:LOCALAPPDATA "Programs\Antigravity.orig"),
    (Join-Path $env:LOCALAPPDATA "Programs\Antigravity"),
    (Join-Path $env:ProgramFiles "Antigravity.orig"),
    (Join-Path $env:ProgramFiles "Antigravity"),
    (Join-Path ${env:ProgramFiles(x86)} "Antigravity.orig"),
    (Join-Path ${env:ProgramFiles(x86)} "Antigravity")
  )
  foreach ($dir in $candidates) {
    if ($dir -and (Test-Path -LiteralPath (Join-Path $dir "resources\app.asar"))) {
      return [System.IO.Path]::GetFullPath($dir)
    }
  }
  return $null
}

$TargetDir = if ($AppDir) { [System.IO.Path]::GetFullPath($AppDir) } else { Join-Path $env:LOCALAPPDATA "AntigravityHakimi" }
if (Test-IsOfficialAntigravityPath $TargetDir) {
  throw "Refusing to write to official Antigravity path: $TargetDir"
}

if (-not $StageOnly -and $NoOverwrite -and (Test-Path -LiteralPath $TargetDir)) {
  throw "Target directory already exists and -NoOverwrite was specified: $TargetDir"
}

$SourceDir = $null
if ($FetchLatest -and -not $Local -and -not $From) {
  Write-Host "[build-hakimi] Fetching/reusing latest official Windows package from feed..." -ForegroundColor Cyan
  $fetchOut = & node (Join-Path $ScriptRoot "scripts\fetch-official.js") --json
  if ($LASTEXITCODE -eq 0 -and $fetchOut) {
    try {
      $fetchRes = $fetchOut | ConvertFrom-Json
      if ($fetchRes.ok -and $fetchRes.cleanDir) {
        $SourceDir = [System.IO.Path]::GetFullPath([string]$fetchRes.cleanDir)
        Write-Host "[build-hakimi] Official feed ready: v$($fetchRes.version) (cached=$($fetchRes.cached))" -ForegroundColor Green
      }
    } catch {}
  }
  if (-not $SourceDir) {
    Write-Warning "[build-hakimi] -FetchLatest failed ($fetchOut); falling back to local official Antigravity if available..."
  }
}

if (-not $SourceDir) {
  $SourceDir = Find-OfficialSourceDir $From
}
if (-not $SourceDir) {
  throw "Could not find official Windows Antigravity installation. Install Antigravity, pass -From <path>, or retry with -FetchLatest."
}
$normSrc = $SourceDir.Replace('\', '/').TrimEnd('/').ToLowerInvariant()
$normDst = $TargetDir.Replace('\', '/').TrimEnd('/').ToLowerInvariant()
if ($normDst -eq $normSrc -or $normDst.StartsWith("$normSrc/")) {
  throw "Refusing to write into official source directory: $TargetDir (source=$SourceDir)"
}
Write-Host "[build-hakimi] Official read-only source: $SourceDir" -ForegroundColor Cyan

$StageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("hakimi-win-stage-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
$StagedApp = Join-Path $StageRoot "AntigravityHakimi"
$TmpIconPng = $null
$TmpIconIco = $null

try {
  Write-Host "[build-hakimi] Copying official app to isolated stage: $StagedApp" -ForegroundColor Cyan
  New-Item -ItemType Directory -Path $StageRoot -Force | Out-Null
  Copy-Item -LiteralPath $SourceDir -Destination $StagedApp -Recurse -Force

  # 1. Optional custom icon preparation (preserve existing custom icon on overwrite unless -DefaultIcon)
  $ExistingCustomIco = Join-Path $TargetDir "resources\hakimi-icon.ico"
  if ($Icon) {
    $TmpIconIco = Join-Path $StageRoot "hakimi-icon.ico"
    $TmpIconPng = Join-Path $StageRoot "hakimi-icon.png"
    $iconArgs = @((Join-Path $ScriptRoot "scripts\build-win-icon.js"), "--input", $Icon, "--out-ico", $TmpIconIco, "--out-png", $TmpIconPng)
    if ($RawIcon) { $iconArgs += "--raw-icon" }
    & node @iconArgs
    if ($LASTEXITCODE -ne 0) { throw "Icon conversion failed." }
    Copy-Item -LiteralPath $TmpIconIco -Destination (Join-Path $StagedApp "resources\hakimi-icon.ico") -Force
  } elseif (-not $DefaultIcon -and (Test-Path -LiteralPath $ExistingCustomIco)) {
    Copy-Item -LiteralPath $ExistingCustomIco -Destination (Join-Path $StagedApp "resources\hakimi-icon.ico") -Force
  }

  # 2. PE64 adaptive region unlock on language_server
  $LsCandidates = @(
    (Join-Path $StagedApp "resources\bin\language_server_windows_x64.exe"),
    (Join-Path $StagedApp "resources\bin\language_server_windows_arm64.exe"),
    (Join-Path $StagedApp "resources\bin\language_server.exe"),
    (Join-Path $StagedApp "resources\app.asar.unpacked\bin\language_server_windows_x64.exe"),
    (Join-Path $StagedApp "resources\app.asar.unpacked\bin\language_server.exe")
  )
  $LsPath = $LsCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  $RegionUnlockStatus = "skipped"
  if ($LsPath) {
    Write-Host "[build-hakimi] Applying PE64 region unlock: $LsPath" -ForegroundColor Cyan
    & node (Join-Path $ScriptRoot "scripts\region-unlock.js") --apply --binary $LsPath
    if ($LASTEXITCODE -ne 0) {
      if ($AllowMissingGate) {
        Write-Warning "[build-hakimi] PE64 region unlock did not match ($LsPath); continuing without binary patch because -AllowMissingGate was specified."
        $RegionUnlockStatus = "skipped_missing_gate"
      } else {
        throw "PE64 region unlock failed on $LsPath (pass -AllowMissingGate to install desktop enhancements without region unlock)"
      }
    } else {
      $RegionUnlockStatus = "patched"
    }
  } else {
    Write-Warning "[build-hakimi] No language_server*.exe found under staged directory; skipping binary unlock."
  }

  # 3. Repack resources\app.asar + sync Electron Fuse/ASAR integrity on Antigravity.exe
  Write-Host "[build-hakimi] Packing enhanced resources\app.asar..." -ForegroundColor Cyan
  $PackArgs = @(
    (Join-Path $ScriptRoot "scripts\pack-hakimi-asar.js"),
    "--src", (Join-Path $SourceDir "resources\app.asar"),
    "--dest", (Join-Path $StagedApp "resources\app.asar"),
    "--client-lang", $ClientLang
  )
  $StagedExe = Join-Path $StagedApp "Antigravity.exe"
  $HashFile = Join-Path $StageRoot "asar-sha256.txt"
  $PackArgs += @("--hash-out", $HashFile)
  if (Test-Path -LiteralPath $StagedExe) { $PackArgs += @("--exe", $StagedExe) }
  if ($TmpIconPng) { $PackArgs += @("--icon-png", $TmpIconPng) }
  if ($StageOnly) { $PackArgs += "--skip-config" }
  & node @PackArgs
  if ($LASTEXITCODE -ne 0) { throw "ASAR packing failed." }

  # 3.5 Write resources\hakimi-build-meta.json for in-app updater & doctor
  $AsarHash = if (Test-Path -LiteralPath $HashFile) { (Get-Content -LiteralPath $HashFile -Raw).Trim() } else { "" }
  $GitCommit = ""
  try {
    $gitOut = & git -C $ScriptRoot rev-parse HEAD 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitOut) { $GitCommit = $gitOut.Trim() }
  } catch {}
  $env:HAKIMI_META_STAGE = $StagedApp
  $env:HAKIMI_META_SRC = $SourceDir
  $env:HAKIMI_META_HASH = $AsarHash
  $env:HAKIMI_META_COMMIT = $GitCommit
  $env:HAKIMI_META_UNLOCK = $RegionUnlockStatus
  $metaCode = "const b=require('./payload/dist/hakimi-builder'), m=require('./payload/dist/modules-config'); b.writeBuildMeta(process.env.HAKIMI_META_STAGE, { platform:'win32', arch:process.arch, officialVersion: m.readBundleShortVersion(process.env.HAKIMI_META_SRC) || 'unknown', hakimiCommit: process.env.HAKIMI_META_COMMIT || '', asarHeaderSha256: process.env.HAKIMI_META_HASH || '', regionUnlockStatus: process.env.HAKIMI_META_UNLOCK || 'skipped' });"
  Push-Location $ScriptRoot
  try { & node -e $metaCode } finally { Pop-Location }

  # 4. Run read-only doctor verification on staged app
  Write-Host "[build-hakimi] Verifying staged build with doctor..." -ForegroundColor Cyan
  & node (Join-Path $ScriptRoot "scripts\doctor.js") --app $StagedApp
  if ($LASTEXITCODE -ne 0) { throw "Staged build failed doctor verification." }

  if ($StageOnly) {
    Write-Host "[build-hakimi] -StageOnly verification PASSED. Cleaning temporary stage." -ForegroundColor Green
    exit 0
  }

  # 5. Stop running processes strictly inside TargetDir (never official Antigravity)
  if (Test-Path -LiteralPath $TargetDir) {
    $normTarget = $TargetDir.ToLowerInvariant()
    $running = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normTarget)
    }
    if ($running) {
      if ($NoRestart) {
        Write-Warning "[build-hakimi] Target 哈基米 processes are running; closing them before swap..."
      }
      foreach ($p in $running) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      }
      Start-Sleep -Milliseconds 800
    }
  }

  # 6. Atomic directory swap with automatic .prev rollback
  $ParentDir = Split-Path -Parent $TargetDir
  if (-not (Test-Path -LiteralPath $ParentDir)) {
    New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
  }
  $PrevDir = "$TargetDir.prev.$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
  $HadExisting = Test-Path -LiteralPath $TargetDir
  if ($HadExisting) {
    Move-Item -LiteralPath $TargetDir -Destination $PrevDir -Force
  }
  try {
    Move-Item -LiteralPath $StagedApp -Destination $TargetDir -Force
  } catch {
    if ($HadExisting -and (Test-Path -LiteralPath $PrevDir)) {
      Move-Item -LiteralPath $PrevDir -Destination $TargetDir -Force -ErrorAction SilentlyContinue
    }
    throw "Atomic swap failed (rolled back previous install): $_"
  }
  if ($HadExisting -and (Test-Path -LiteralPath $PrevDir)) {
    Remove-Item -LiteralPath $PrevDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  # 7. Create Desktop & Start Menu shortcuts
  if (-not $NoShortcut) {
    $ExePath = Join-Path $TargetDir "Antigravity.exe"
    $CustomIco = Join-Path $TargetDir "resources\hakimi-icon.ico"
    $IconLoc = if (Test-Path -LiteralPath $CustomIco) { "$CustomIco,0" } else { "$ExePath,0" }
    $Wsh = New-Object -ComObject WScript.Shell
    $ShortcutTargets = @(
      (Join-Path ([Environment]::GetFolderPath("Desktop")) "哈基米.lnk"),
      (Join-Path ([Environment]::GetFolderPath("Programs")) "哈基米.lnk")
    )
    foreach ($lnk in $ShortcutTargets) {
      try {
        $sc = $Wsh.CreateShortcut($lnk)
        $sc.TargetPath = $ExePath
        $sc.WorkingDirectory = $TargetDir
        $sc.IconLocation = $IconLoc
        $sc.Description = "哈基米 (Windows) - Antigravity 增强版"
        $sc.Save()
      } catch {}
    }
  }

  # 8. Best-effort agy.exe CLI region unlock
  if (-not $NoCli) {
    Write-Host "[build-hakimi] Checking local agy.exe CLI..." -ForegroundColor Cyan
    $cliArgs = @((Join-Path $ScriptRoot "scripts\cli-unlock.js"), "--apply")
    if ($CliBin) { $cliArgs += @("--binary", $CliBin) } else { $cliArgs += "--optional" }
    & node @cliArgs
  }

  Write-Host "[build-hakimi] Installed successfully to: $TargetDir" -ForegroundColor Green

  if (-not $NoRestart) {
    $LaunchExe = Join-Path $TargetDir "Antigravity.exe"
    if (Test-Path -LiteralPath $LaunchExe) {
      Write-Host "[build-hakimi] Launching 哈基米 (Windows)..." -ForegroundColor Green
      # Launch via explorer.exe so GUI process is fully detached from the installer console
      Start-Process -FilePath "explorer.exe" -ArgumentList @($LaunchExe)
    }
  }
} finally {
  if (Test-Path -LiteralPath $StageRoot) {
    Remove-Item -LiteralPath $StageRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

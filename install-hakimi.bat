@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%build-hakimi.ps1"

if not exist "%PS_SCRIPT%" (
  echo [ERROR] build-hakimi.ps1 not found in "%SCRIPT_DIR%".
  pause
  exit /b 1
)

where git.exe >nul 2>&1
if %ERRORLEVEL%==0 (
  if exist "%SCRIPT_DIR%.git" (
    echo [install-hakimi] Checking for repository updates (git pull --ff-only)...
    git -C "%SCRIPT_DIR%" pull --ff-only
    if errorlevel 1 (
      echo [install-hakimi] git pull skipped or failed ^(offline / local changes^); continuing with local code.
    )
    echo.
  )
)

where pwsh.exe >nul 2>&1
if %ERRORLEVEL%==0 (
  set "PS_BIN=pwsh.exe"
) else (
  set "PS_BIN=powershell.exe"
)

echo [install-hakimi] Launching %PS_BIN% -File "%PS_SCRIPT%" %*
"%PS_BIN%" -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" %*
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if not "%EXIT_CODE%"=="0" (
  echo [install-hakimi] Failed with exit code %EXIT_CODE%.
  pause
  exit /b %EXIT_CODE%
)

echo [install-hakimi] Completed successfully.
pause
exit /b 0

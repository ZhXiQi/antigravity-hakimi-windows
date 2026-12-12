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

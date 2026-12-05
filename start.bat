@echo off
cd /d "%~dp0"
set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Installing the long-term support release.
  echo Windows will ask for permission. This can take a few minutes.
  if not exist "%~dp0install-node.ps1" (
    echo The Node.js installer is missing.
    pause
    exit /b 1
  )
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0install-node.ps1'; exit $p.ExitCode"
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js could not be installed.
    echo Install the LTS version from https://nodejs.org and run this file again.
    echo If Windows asked for a restart, restart the computer first.
    pause
    exit /b 1
  )
)
if not exist "node_modules\electron\dist\electron.exe" (
  echo First launch installs the desktop app. This can take a few minutes.
  call npm install
  if errorlevel 1 (
    echo Install failed.
    pause
    exit /b 1
  )
)
if not exist "node_modules\trystero\package.json" (
  echo Updating the app.
  call npm install
  if errorlevel 1 (
    echo Install failed.
    pause
    exit /b 1
  )
)
start "" /D "%~dp0." "%~dp0node_modules\electron\dist\electron.exe" .

@echo off
cd /d "%~dp0"
set "PATH=C:\Program Files\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to run HUSH.
  echo Install the LTS version from https://nodejs.org and run this file again.
  pause
  exit /b 1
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

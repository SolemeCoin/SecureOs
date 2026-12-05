@echo off
cd /d "%~dp0"
set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto installnode
goto deps

:installnode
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
if not errorlevel 1 goto deps
echo Node.js could not be installed.
echo Install the LTS version from https://nodejs.org and run this file again.
echo If Windows asked for a restart, restart the computer first.
pause
exit /b 1

:deps
if exist "node_modules\electron\dist\electron.exe" if exist "node_modules\trystero\package.json" goto launch
echo Installing the desktop app. This can take a few minutes.
call npm install --include=dev --foreground-scripts
if exist "node_modules\electron\dist\electron.exe" goto launch
if not exist "%~dp0install-shell.js" goto badinstall
echo Downloading the desktop shell.
node "%~dp0install-shell.js"
if errorlevel 1 goto badinstall
if exist "node_modules\electron\dist\electron.exe" goto launch

:badinstall
echo The desktop shell did not install, so the app was not opened.
echo Check the connection and run this file again.
pause
exit /b 1

:launch
if not exist "node_modules\trystero\package.json" goto badinstall
start "" "%cd%\node_modules\electron\dist\electron.exe" .

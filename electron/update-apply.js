const { spawn, spawnSync } = require("child_process");
const fs = require("fs");

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function pid(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function portableScript({ waitPid, parentPid, source, dest }) {
  return `
$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'Notes update'
& schtasks.exe /Delete /TN NotesUpdate /F | Out-Null
$WaitPid = ${pid(waitPid)}
$ParentPid = ${pid(parentPid)}
$Source = ${psQuote(source)}
$Dest = ${psQuote(dest)}
Write-Host 'Installing the Notes update.'
function Wait-Gone([int]$ProcessId, [int]$Minutes) {
  if ($ProcessId -le 0) { return }
  $deadline = (Get-Date).AddMinutes($Minutes)
  while ((Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
    Start-Sleep -Milliseconds 400
  }
}
function Test-HoldsApp([int]$ProcessId, [string]$Path) {
  if ($ProcessId -le 0) { return $false }
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  $leaf = [System.IO.Path]::GetFileNameWithoutExtension($Path)
  if ($proc.ProcessName -eq $leaf) { return $true }
  try { return ($proc.Path -eq $Path) } catch { return $false }
}
function Test-Writable([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $true }
  try {
    $stream = [System.IO.File]::Open($Path, 'Open', 'ReadWrite', 'None')
    $stream.Close()
    return $true
  } catch {
    return $false
  }
}
Write-Host 'Waiting for Notes to close.'
Wait-Gone $WaitPid 3
if (Test-HoldsApp $ParentPid $Dest) {
  Write-Host 'Waiting for Windows to release the app file.'
  Wait-Gone $ParentPid 10
}
$deadline = (Get-Date).AddMinutes(3)
while (-not (Test-Writable $Dest) -and ((Get-Date) -lt $deadline)) {
  Start-Sleep -Milliseconds 500
}
$destDir = Split-Path -Parent $Dest
$leaf = Split-Path -Leaf $Dest
$backup = Join-Path $destDir ($leaf + '.old')
$replaced = $false
if (-not (Test-Path -LiteralPath $Source)) {
  Write-Host 'The downloaded update is missing.'
} else {
  foreach ($attempt in 1..40) {
    try {
      if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction Stop }
      if (Test-Path -LiteralPath $Dest) { Rename-Item -LiteralPath $Dest -NewName ($leaf + '.old') -ErrorAction Stop }
      Copy-Item -LiteralPath $Source -Destination $Dest -Force -ErrorAction Stop
      $replaced = $true
      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
      break
    } catch {
      if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $Dest)) {
        Rename-Item -LiteralPath $backup -NewName $leaf -ErrorAction SilentlyContinue
      }
      Start-Sleep -Seconds 1
    }
  }
}
if ($replaced) {
  Write-Host 'Opening Notes.'
  if (-not ($env:NOTES_UPDATE_NO_LAUNCH -eq '1')) {
    Start-Process -FilePath $Dest -WorkingDirectory $destDir | Out-Null
  }
  Start-Sleep -Seconds 1
  exit 0
}
Write-Host 'Could not replace the app file.'
Write-Host 'The new app was downloaded here:'
Write-Host $Source
if ((Test-Path -LiteralPath $Dest) -and -not ($env:NOTES_UPDATE_NO_LAUNCH -eq '1')) {
  Start-Process -FilePath $Dest -WorkingDirectory $destDir | Out-Null
}
Write-Host 'Press Enter to close this window.'
[void](Read-Host)
exit 1
`.trimStart();
}

function sourceScript({ waitPid, source, dest }) {
  return `
$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'Notes update'
& schtasks.exe /Delete /TN NotesUpdate /F | Out-Null
$WaitPid = ${pid(waitPid)}
$Source = ${psQuote(source)}
$Dest = ${psQuote(dest)}
Write-Host 'Installing the Notes update.'
$deadline = (Get-Date).AddMinutes(3)
while (($WaitPid -gt 0) -and (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
  Start-Sleep -Milliseconds 400
}
if (($WaitPid -gt 0) -and (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue)) {
  Write-Host 'Notes is still open, so the update was not applied.'
  Write-Host 'Press Enter to close this window.'
  [void](Read-Host)
  exit 1
}
Write-Host 'Copying the new files.'
& robocopy $Source $Dest /E /R:2 /W:1 /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null
if ($LASTEXITCODE -ge 8) {
  Write-Host 'Could not copy the update.'
  Write-Host 'Press Enter to close this window.'
  [void](Read-Host)
  exit 1
}
Write-Host 'Finishing the install.'
$env:PATH = "$env:ProgramFiles\\nodejs;$env:PATH"
Set-Location -LiteralPath $Dest
$npm = Join-Path $env:ProgramFiles 'nodejs\\npm.cmd'
if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm' }
& $npm install --include=dev
if ($LASTEXITCODE -ne 0) {
  Write-Host 'The files were copied. Starting Notes anyway.'
}
Start-Process -FilePath (Join-Path $Dest 'start.bat') -WorkingDirectory $Dest | Out-Null
Start-Sleep -Seconds 1
exit 0
`.trimStart();
}

function launchUpdater(scriptPath) {
  const system = process.env.SystemRoot || "C:\\Windows";
  const powershell = `${system}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const schtasks = `${system}\\System32\\schtasks.exe`;
  const command = `${powershell} -NoProfile -ExecutionPolicy Bypass -WindowStyle Normal -File "${scriptPath}"`;
  const created = spawnSync(schtasks, [
    "/Create", "/F", "/IT",
    "/TN", "NotesUpdate",
    "/SC", "ONCE",
    "/ST", "23:59",
    "/RL", "LIMITED",
    "/TR", command,
  ], { windowsHide: true });
  if (created.status === 0) {
    const ran = spawnSync(schtasks, ["/Run", "/TN", "NotesUpdate"], { windowsHide: true });
    if (ran.status === 0) return;
  }
  const child = spawn(powershell, [
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-WindowStyle", "Normal",
    "-File", scriptPath,
  ], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

function writeUpdater(file, contents) {
  fs.writeFileSync(file, contents, "utf8");
}

module.exports = {
  launchUpdater,
  portableScript,
  sourceScript,
  writeUpdater,
};

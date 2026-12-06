const { app, BrowserWindow, Menu, dialog, protocol, session, net, ipcMain, shell, clipboard, webContents } = require("electron");
const { spawn, spawnSync } = require("child_process");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { createBrowserSeal } = require("./browser-seal");

const APP_ROOT = path.resolve(__dirname, "..");
app.setPath("userData", path.join(app.getPath("appData"), "hush"));
app.setName("Notes");
app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/\S+/, "");
app.commandLine.appendSwitch("force-webrtc-ip-handling-policy", "default_public_interface_only");
app.commandLine.appendSwitch("enable-features", "EncryptedClientHello");
const ALLOWED_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs", ".svg", ".png", ".webp", ".ico"]);

protocol.registerSchemesAsPrivileged([
  {
    scheme: "hush",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const browserSeal = createBrowserSeal(app);
let mainWindow = null;
let menuSignedIn = false;
let sealing = false;
let guestStarted = false;

function sendMenu(command) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("menu-command", command);
}

function installMenu() {
  const signedIn = menuSignedIn;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "File",
        submenu: [
          { label: "New note", accelerator: "CmdOrCtrl+N", click: () => sendMenu("new-note") },
          { label: "Delete note", click: () => sendMenu("delete-note") },
          { type: "separator" },
          { label: "Lock", visible: signedIn, click: () => sendMenu("lock") },
          { type: "separator", visible: signedIn },
          { role: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "View",
        submenu: [
          { label: "Notes", click: () => sendMenu("show-notes") },
          { label: "Files", visible: signedIn, click: () => sendMenu("show-files") },
          { label: "Messages", visible: signedIn, click: () => sendMenu("show-messages") },
          { label: "Browser", visible: signedIn, click: () => sendMenu("show-browser") },
        ],
      },
      {
        label: "Help",
        submenu: [
          { label: "Check for updates", click: () => { void checkForUpdates(true); } },
          { label: "About Notes", click: () => sendMenu("about") },
        ],
      },
    ])
  );
}

ipcMain.handle("set-menu-mode", (_event, mode) => {
  menuSignedIn = mode === "signed-in";
  installMenu();
  return true;
});

const RELEASES_URL = "https://api.github.com/repos/SolemeCoin/SecureOs/releases/latest";
let updateCheck = null;

function versionParts(value) {
  const pieces = String(value || "").trim().replace(/^v/i, "").split(".");
  return [0, 1, 2].map((index) => {
    const match = /^(\d+)/.exec(pieces[index] || "");
    return match ? Number(match[1]) : 0;
  });
}

function isNewerRelease(remote, local) {
  const left = versionParts(remote);
  const right = versionParts(local);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] > right[index]) return true;
    if (left[index] < right[index]) return false;
  }
  return false;
}

function notify(text) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("app-notice", text);
}

function archiveUrl(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("That release could not be installed.");
  return `https://github.com/SolemeCoin/SecureOs/archive/refs/tags/${tag}.zip`;
}

function updateHostAllowed(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "github.com"
    || host === "codeload.github.com"
    || host === "release-assets.githubusercontent.com"
    || host.endsWith(".githubusercontent.com");
}

function downloadToFile(url, dest, limits) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      fs.rmSync(dest, { force: true });
      reject(error instanceof Error ? error : new Error("The update could not be downloaded."));
    };
    const request = (current, redirectsLeft) => {
      let parsed;
      try {
        parsed = new URL(current);
      } catch {
        fail(new Error("The update could not be downloaded."));
        return;
      }
      if (parsed.protocol !== "https:" || !updateHostAllowed(parsed.hostname)) {
        fail(new Error("The update could not be downloaded."));
        return;
      }
      const req = https.get(current, { headers: { "User-Agent": "Notes" } }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            fail(new Error("The update could not be downloaded."));
            return;
          }
          request(new URL(res.headers.location, current).toString(), redirectsLeft - 1);
          return;
        }
        if (status !== 200) {
          res.resume();
          fail(new Error(`The update could not be downloaded (${status}).`));
          return;
        }
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on("error", () => fail(new Error("The update could not be downloaded.")));
        res.on("error", () => fail(new Error("The update could not be downloaded.")));
        file.on("finish", () => {
          file.close(() => {
            try {
              const info = fs.statSync(dest);
              const magic = Buffer.alloc(limits.magic.length);
              const handle = fs.openSync(dest, "r");
              fs.readSync(handle, magic, 0, magic.length, 0);
              fs.closeSync(handle);
              if (info.size < limits.min || info.size > limits.max || !magic.equals(limits.magic)) {
                fail(new Error("The update download was not valid."));
                return;
              }
              if (settled) return;
              settled = true;
              resolve(info.size);
            } catch {
              fail(new Error("The update download was not valid."));
            }
          });
        });
      });
      req.on("error", () => fail(new Error("The update could not be downloaded.")));
    };
    request(url, 5);
  });
}

function runUpdater(scriptPath, pairs) {
  const system = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const quote = (value) => `"${String(value).replace(/"/g, "")}"`;
  const tail = pairs.map(([flag, value]) => `${flag} ${quote(value)}`).join(" ");
  const command = `start "" /min ${quote(powershell)} -NoProfile -ExecutionPolicy Bypass -File ${quote(scriptPath)} ${tail}`;
  const child = spawn(path.join(system, "System32", "cmd.exe"), ["/d", "/c", command], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

const APPLY_UPDATE = `
param(
  [Parameter(Mandatory = $true)][int]$WaitPid,
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Dest
)
$ErrorActionPreference = "Stop"
Write-Host "Installing the Notes update."
$deadline = (Get-Date).AddMinutes(3)
while ((Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
}
if (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) {
  Write-Host "Notes is still open, so the update was not applied."
  exit 1
}
& robocopy $Source $Dest /E /R:2 /W:1 /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null
if ($LASTEXITCODE -ge 8) {
  Write-Host "Could not copy the update."
  exit 1
}
$env:PATH = "$env:ProgramFiles\\nodejs;$env:PATH"
Set-Location -LiteralPath $Dest
$npm = Join-Path $env:ProgramFiles "nodejs\\npm.cmd"
if (-not (Test-Path -LiteralPath $npm)) { $npm = "npm" }
& $npm install --include=dev
if ($LASTEXITCODE -ne 0) {
  Write-Host "Could not finish installing the update."
}
Start-Process -FilePath (Join-Path $Dest "start.bat") -WorkingDirectory $Dest
`;

const APPLY_PORTABLE = `
param(
  [Parameter(Mandatory = $true)][int]$WaitPid,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Dest
)
$ErrorActionPreference = "Stop"
function Wait-Gone([int]$ProcessId) {
  if ($ProcessId -le 0) { return }
  $deadline = (Get-Date).AddMinutes(3)
  while ((Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
  }
}
Wait-Gone $WaitPid
$destDir = Split-Path -Parent $Dest
$staged = Join-Path $destDir ".notes-update.exe"
$leaf = Split-Path -Leaf $Dest
$backup = Join-Path $destDir ($leaf + ".old")
Copy-Item -LiteralPath $Source -Destination $staged -Force
$replaced = $false
foreach ($try in 1..180) {
  try {
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction Stop }
    if (Test-Path -LiteralPath $Dest) { Rename-Item -LiteralPath $Dest -NewName ($leaf + ".old") -ErrorAction Stop }
    Move-Item -LiteralPath $staged -Destination $Dest -Force -ErrorAction Stop
    $replaced = $true
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
    break
  } catch {
    if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $Dest)) {
      Rename-Item -LiteralPath $backup -NewName $leaf -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
  }
}
if (-not $replaced) { Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath $Dest) { Start-Process -FilePath $Dest -WorkingDirectory $destDir }
if (-not $replaced) { exit 1 }
`;

async function installRelease(tag) {
  const root = path.join(app.getPath("temp"), "notes-update");
  const zipPath = path.join(root, "update.zip");
  const unpacked = path.join(root, "unpacked");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(unpacked, { recursive: true });
  notify("Downloading the update.");
  await downloadToFile(archiveUrl(tag), zipPath, {
    min: 1024,
    max: 80 * 1024 * 1024,
    magic: Buffer.from("PK"),
  });
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const extracted = spawnSync(tar, ["-xf", zipPath, "-C", unpacked], { windowsHide: true });
  if (extracted.status !== 0) throw new Error("The update could not be unpacked.");
  const folders = fs.readdirSync(unpacked, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (folders.length !== 1) throw new Error("The update could not be unpacked.");
  const source = path.join(unpacked, folders[0].name);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
  if (manifest.version !== tag.replace(/^v/, "")) throw new Error("The update did not match the release.");
  const scriptPath = path.join(root, "apply.ps1");
  fs.writeFileSync(scriptPath, APPLY_UPDATE.trimStart(), "utf8");
  runUpdater(scriptPath, [
    ["-WaitPid", String(process.pid)],
    ["-Source", source],
    ["-Dest", APP_ROOT],
  ]);
  notify("Notes will close and reopen with the update.");
  app.quit();
}

function portableExePath() {
  const raw = process.env.PORTABLE_EXECUTABLE_FILE;
  if (typeof raw !== "string" || !raw) return "";
  const resolved = path.resolve(raw);
  if (!path.isAbsolute(resolved) || path.extname(resolved).toLowerCase() !== ".exe") return "";
  if (!fs.existsSync(resolved)) return "";
  return resolved;
}

function portableDownloadUrl(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("That release could not be installed.");
  return `https://github.com/SolemeCoin/SecureOs/releases/download/${tag}/Notes-${tag.slice(1)}.exe`;
}

async function installPortableRelease(release) {
  const tag = String(release && release.tag_name || "");
  const dest = portableExePath();
  if (!dest) throw new Error("This copy cannot replace its own app file.");
  const assetName = `Notes-${tag.slice(1)}.exe`;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  if (!assets.some((asset) => asset && asset.name === assetName)) {
    throw new Error("That release does not include an app file.");
  }
  const root = path.join(app.getPath("temp"), "notes-exe-update");
  const downloadPath = path.join(root, assetName);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  notify("Downloading the update.");
  await downloadToFile(portableDownloadUrl(tag), downloadPath, {
    min: 30 * 1024 * 1024,
    max: 400 * 1024 * 1024,
    magic: Buffer.from("MZ"),
  });
  const scriptPath = path.join(root, "apply-exe.ps1");
  fs.writeFileSync(scriptPath, APPLY_PORTABLE.trimStart(), "utf8");
  runUpdater(scriptPath, [
    ["-WaitPid", String(process.pid)],
    ["-ParentPid", "0"],
    ["-Source", downloadPath],
    ["-Dest", dest],
  ]);
  notify("Notes will close and reopen with the update.");
  app.quit();
}

function checkForUpdates(manual) {
  if (updateCheck) return updateCheck;
  updateCheck = (async () => {
    try {
      const response = await fetch(RELEASES_URL, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "Notes",
        },
      });
      if (!response.ok) throw new Error(String(response.status));
      const release = await response.json();
      const tag = String(release.tag_name || "");
      const newer = isNewerRelease(tag, app.getVersion());
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (!newer) {
        if (manual) {
          await dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "Notes",
            message: "Notes is up to date.",
            buttons: ["OK"],
            noLink: true,
          });
        }
        return;
      }
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "info",
        title: "Notes",
        message: "A new version of Notes is available.",
        detail: app.isPackaged
          ? `Version ${tag.replace(/^v/i, "")} replaces this app file. Your saved files stay on this computer.`
          : `Version ${tag.replace(/^v/i, "")} can be installed now. This copy is ${app.getVersion()}. Your saved files stay on this computer.`,
        buttons: ["Install update", "Later"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (choice.response !== 0) return;
      try {
        if (app.isPackaged) await installPortableRelease(release);
        else await installRelease(tag);
      } catch (error) {
        const message = error && error.message ? error.message : "The update could not be installed.";
        notify(message);
        if (mainWindow && !mainWindow.isDestroyed()) {
          await dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "Notes",
            message,
            buttons: ["OK"],
            noLink: true,
          });
        }
      }
    } catch (error) {
      console.error(error);
      if (manual && mainWindow && !mainWindow.isDestroyed()) {
        await dialog.showMessageBox(mainWindow, {
          type: "info",
          title: "Notes",
          message: "Could not check for updates.",
          buttons: ["OK"],
          noLink: true,
        });
      }
    } finally {
      updateCheck = null;
    }
  })();
  return updateCheck;
}

function isInsideApp(filePath) {
  const resolved = path.resolve(filePath);
  const root = APP_ROOT.endsWith(path.sep) ? APP_ROOT : APP_ROOT + path.sep;
  return resolved.startsWith(root) && resolved !== APP_ROOT;
}

function serveApp(request) {
  let pathname = "/index.html";
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname || "/");
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (pathname === "/") pathname = "/index.html";
  const relative = pathname.replace(/^[/\\]+/, "");
  if (!relative || relative.includes("\0") || relative.split(/[/\\]/).includes("..")) {
    return new Response("Not found", { status: 404 });
  }
  const extension = path.extname(relative).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    return new Response("Not found", { status: 404 });
  }
  const filePath = path.join(APP_ROOT, relative);
  if (!isInsideApp(filePath)) return new Response("Not found", { status: 404 });
  if (extension === ".mjs" || extension === ".js") {
    const body = fs.readFileSync(filePath);
    return new Response(body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
  }
  return net.fetch(pathToFileURL(filePath).toString());
}

const QUIET_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "speaker-selection"]);
const ASK_PERMISSIONS = new Set([
  "media",
  "geolocation",
  "notifications",
  "display-capture",
  "clipboard-read",
  "idle-detection",
  "midi",
  "window-management",
  "mediaKeySystem",
  "pointerLock",
  "keyboardLock",
]);
const permissionChoices = new Map();

function siteOrigin(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

function permissionKey(origin, permission) {
  return `${origin}\n${permission}`;
}

function topOrigin(details) {
  try {
    const frame = details && details.frame;
    const top = frame && frame.top ? frame.top : frame;
    return siteOrigin(top && top.url);
  } catch {
    return "";
  }
}

function thirdPartyRequest(details) {
  if (!details || details.resourceType === "mainFrame") return false;
  const target = siteOrigin(details.url);
  const page = topOrigin(details) || siteOrigin(details.referrer);
  return Boolean(target && page && target !== page);
}

const DEVICE_HINTS = new Set([
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-wow64",
  "sec-ch-ua-form-factors",
  "device-memory",
  "downlink",
  "ect",
  "rtt",
  "sec-ch-dpr",
  "sec-ch-width",
  "sec-ch-viewport-width",
  "sec-ch-viewport-height",
  "sec-ch-prefers-color-scheme",
  "sec-ch-prefers-reduced-motion",
  "sec-ch-prefers-reduced-transparency",
]);

const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "twclid", "ttclid",
  "igshid", "igsh", "mc_eid", "mkt_tok", "_hsenc", "_hsmi", "yclid", "ofbclid",
  "vero_id", "vero_conv", "_kx", "li_fat_id", "epik", "srsltid",
]);

function isLocalHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "0.0.0.0" || host === "::" || host === "::1") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const parts = [v4[1], v4[2], v4[3], v4[4]].map(Number);
    if (parts.some((part) => part > 255)) return false;
    if (parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return false;
  }
  if (host.includes(":")) return host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd");
  return false;
}

function upgradedHttps(raw) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    return "";
  }
  if (url.protocol !== "http:") return "";
  if (url.port && url.port !== "80") return "";
  if (isLocalHostname(url.hostname)) return "";
  url.protocol = "https:";
  url.port = "";
  return url.toString();
}

function cleanTrackingUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    const name = key.toLowerCase();
    if (name.startsWith("utm_") || TRACKING_PARAMS.has(name)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? url.toString() : "";
}

function permissionLabel(permission, details) {
  if (permission === "media") {
    const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
    const camera = types.includes("video");
    const mic = types.includes("audio");
    if (camera && mic) return "the camera and microphone";
    if (camera) return "the camera";
    if (mic) return "the microphone";
    return "the camera or microphone";
  }
  const labels = {
    geolocation: "your location",
    notifications: "to show notifications",
    "display-capture": "to share your screen",
    "clipboard-read": "to read the clipboard",
    "idle-detection": "to see if you are at the computer",
    midi: "MIDI devices",
    "window-management": "to see other windows",
    mediaKeySystem: "to play protected video",
    pointerLock: "to lock the pointer",
    keyboardLock: "to lock the keyboard",
  };
  return labels[permission] || "extra access";
}

function rememberPermission(origin, permission, allow) {
  permissionChoices.set(permissionKey(origin, permission), allow === true);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("site-permission", { origin, permission, allow: allow === true });
}

function configureGuestBrowser() {
  const guest = session.fromPartition("persist:hush-browser");
  fs.mkdirSync(browserSeal.downloadsDir(), { recursive: true });
  guest.setDownloadPath(browserSeal.downloadsDir());
  guest.setUserAgent(app.userAgentFallback);
  guest.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (QUIET_PERMISSIONS.has(permission)) return true;
    if (!ASK_PERMISSIONS.has(permission)) return false;
    const origin = siteOrigin(requestingOrigin || details?.securityOrigin || details?.requestingUrl || "");
    if (!origin) return false;
    return permissionChoices.get(permissionKey(origin, permission)) === true;
  });
  guest.setPermissionRequestHandler((_contents, permission, callback, details) => {
    if (QUIET_PERMISSIONS.has(permission)) {
      callback(true);
      return;
    }
    if (!ASK_PERMISSIONS.has(permission)) {
      callback(false);
      return;
    }
    const origin = siteOrigin(details?.requestingUrl || details?.securityOrigin || "");
    if (!origin) {
      callback(false);
      return;
    }
    const known = permissionChoices.get(permissionKey(origin, permission));
    if (known === true || known === false) {
      callback(known);
      return;
    }
    let host = origin;
    try {
      host = new URL(origin).host;
    } catch {
      /* The origin string is enough. */
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    dialog.showMessageBox(parent, {
      type: "question",
      title: "Notes",
      message: `${host} wants ${permissionLabel(permission, details)}.`,
      buttons: ["Block", "Allow"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then((result) => {
      const allow = result.response === 1;
      rememberPermission(origin, permission, allow);
      callback(allow);
    }).catch(() => {
      callback(false);
    });
  });
  const pageFilter = { urls: ["http://*/*", "https://*/*"] };
  guest.webRequest.onBeforeSendHeaders(pageFilter, (details, callback) => {
    const headers = { ...(details.requestHeaders || {}) };
    headers["Sec-GPC"] = "1";
    for (const key of Object.keys(headers)) {
      if (DEVICE_HINTS.has(key.toLowerCase())) delete headers[key];
    }
    const target = siteOrigin(details.url);
    const refererKey = Object.keys(headers).find((key) => key.toLowerCase() === "referer");
    const from = siteOrigin(refererKey ? headers[refererKey] : details.referrer)
      || ((details.resourceType === "image" || details.resourceType === "media") ? topOrigin(details) : "");
    if (target && from && target !== from) headers[refererKey || "Referer"] = `${from}/`;
    if (thirdPartyRequest(details)) {
      const keepMediaValidators = details.resourceType === "media";
      for (const key of Object.keys(headers)) {
        const name = key.toLowerCase();
        if (name === "cookie") delete headers[key];
        if (!keepMediaValidators && (name === "if-none-match" || name === "if-modified-since")) delete headers[key];
      }
    }
    callback({ requestHeaders: headers });
  });
  guest.webRequest.onHeadersReceived(pageFilter, (details, callback) => {
    const headers = { ...(details.responseHeaders || {}) };
    for (const key of Object.keys(headers)) {
      const name = key.toLowerCase();
      if (name === "accept-ch" || name === "critical-ch" || name === "accept-ch-lifetime") delete headers[key];
    }
    if (thirdPartyRequest(details)) {
      const keepMediaValidators = details.resourceType === "media";
      for (const key of Object.keys(headers)) {
        const name = key.toLowerCase();
        if (name === "set-cookie") delete headers[key];
        if (!keepMediaValidators && name === "etag") delete headers[key];
      }
    }
    callback({ responseHeaders: headers });
  });
  guest.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    const secureUrl = upgradedHttps(details.url);
    if (secureUrl && secureUrl !== details.url) {
      if (details.method === "GET" || details.method === "HEAD") callback({ redirectURL: secureUrl });
      else callback({ cancel: true });
      return;
    }
    if (details.resourceType === "ping") {
      callback({ cancel: true });
      return;
    }
    if (contentBlocker && requestBlocked(details.url)) {
      callback({ cancel: true });
      return;
    }
    if ((details.resourceType === "mainFrame" || details.resourceType === "subFrame") && details.method === "GET") {
      const cleaned = cleanTrackingUrl(details.url);
      if (cleaned && cleaned !== details.url) {
        callback({ redirectURL: cleaned });
        return;
      }
    }
    callback({});
  });
  guest.on("will-download", (_event, item, webContents) => {
    const contentsId = webContents && webContents.id;
    const library = forgetLibraryDownload(contentsId);
    if (library) {
      fs.mkdirSync(importDir, { recursive: true });
      const dest = path.join(importDir, `${Date.now()}-${safeDownloadName(item.getFilename())}`);
      item.setSavePath(dest);
      let rejected = "";
      const report = () => {
        const total = item.getTotalBytes();
        if (total > MAX_LIBRARY_VIDEO) {
          rejected = "That video is too large to save from the browser.";
          item.cancel();
          return;
        }
        sendToApp("library-download", {
          state: "progress",
          received: item.getReceivedBytes(),
          total,
          filename: item.getFilename(),
        });
      };
      report();
      item.on("updated", report);
      item.on("done", (_doneEvent, state) => {
        if (rejected || state !== "completed") {
          fs.promises.unlink(dest).catch(() => {});
          sendToApp("library-download", { state: "failed", error: rejected || "The video download stopped." });
          return;
        }
        void finishLibraryDownload(dest, item);
      });
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const send = (state) => {
      const savePath = item.getSavePath();
      if (state === "completed" && savePath) allowedDownloads.add(savePath);
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.send("download-update", {
        id,
        filename: item.getFilename(),
        savePath,
        state,
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
      });
    };
    send("progress");
    item.on("updated", () => send("progress"));
    item.on("done", (_doneEvent, state) => send(state));
  });
}

const allowedDownloads = new Set();
const allowedImports = new Set();
const expectedLibrary = new Map();
const MAX_LIBRARY_VIDEO = 800 * 1024 * 1024;
const MAX_IMPORT_READ = 4 * 1024 * 1024;
const importDir = path.join(app.getPath("temp"), "notes-import");

function rememberLibraryDownload(contentsId) {
  const id = Number(contentsId);
  if (!Number.isInteger(id) || id <= 0) return false;
  expectedLibrary.set(id, (expectedLibrary.get(id) || 0) + 1);
  return true;
}

function forgetLibraryDownload(contentsId) {
  const id = Number(contentsId);
  const count = expectedLibrary.get(id) || 0;
  if (count <= 1) expectedLibrary.delete(id);
  else expectedLibrary.set(id, count - 1);
  return count > 0;
}

ipcMain.handle("set-site-permissions", (event, list) => {
  if (!fromApp(event)) return false;
  permissionChoices.clear();
  if (!Array.isArray(list)) return true;
  for (const item of list.slice(0, 400)) {
    const origin = siteOrigin(item && item.origin);
    const permission = item && typeof item.permission === "string" ? item.permission : "";
    if (!origin || !ASK_PERMISSIONS.has(permission)) continue;
    permissionChoices.set(permissionKey(origin, permission), item.allow === true);
  }
  return true;
});

ipcMain.handle("clear-site-permissions", (event, pageUrl) => {
  if (!fromApp(event)) return false;
  const origin = siteOrigin(pageUrl);
  if (!origin) return false;
  for (const key of [...permissionChoices.keys()]) {
    if (key.startsWith(`${origin}\n`)) permissionChoices.delete(key);
  }
  return true;
});

ipcMain.handle("expect-library-download", (_event, contentsId) => rememberLibraryDownload(contentsId));
ipcMain.handle("cancel-library-download", (_event, contentsId) => forgetLibraryDownload(contentsId));

function safeDownloadName(name) {
  const cleaned = String(name || "video").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "").slice(0, 80);
  return cleaned || "video";
}

function sniffVideo(bytes, mime, filename) {
  const header = String(mime || "").split(";")[0].trim().toLowerCase();
  const lowerName = String(filename || "").toLowerCase();
  if (bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp") {
    return bytes.toString("ascii", 8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return header === "video/x-matroska" || lowerName.endsWith(".mkv") ? "video/x-matroska" : "video/webm";
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "AVI ") return "video/x-msvideo";
  const sample = bytes.subarray(0, 24).toString("utf8").trim().toLowerCase();
  if (sample.startsWith("<") || sample.startsWith("{")) return "";
  if (header.startsWith("video/")) return header;
  return "";
}

async function finishLibraryDownload(dest, item) {
  try {
    const info = await fs.promises.stat(dest);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_LIBRARY_VIDEO) {
      await fs.promises.unlink(dest).catch(() => {});
      sendToApp("library-download", {
        state: "failed",
        error: info.size > MAX_LIBRARY_VIDEO ? "That video is too large to save from the browser." : "Could not save that video.",
      });
      return;
    }
    const handle = await fs.promises.open(dest, "r");
    const sample = Buffer.alloc(64);
    await handle.read(sample, 0, 64, 0);
    await handle.close();
    const type = sniffVideo(sample, item.getMimeType(), item.getFilename());
    if (!type) {
      await fs.promises.unlink(dest).catch(() => {});
      sendToApp("library-download", { state: "failed", error: "That page did not provide a video file." });
      return;
    }
    allowedImports.add(dest);
    sendToApp("library-download", {
      state: "completed",
      savePath: dest,
      filename: item.getFilename() || "video",
      type,
      size: info.size,
    });
  } catch {
    await fs.promises.unlink(dest).catch(() => {});
    sendToApp("library-download", { state: "failed", error: "Could not save that video." });
  }
}

ipcMain.handle("read-import-range", async (_event, savePath, start, end) => {
  if (typeof savePath !== "string" || !allowedImports.has(savePath)) return null;
  const from = Number(start);
  const to = Number(end);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to - from > MAX_IMPORT_READ) return null;
  const handle = await fs.promises.open(savePath, "r");
  try {
    const length = to - from;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, from);
    return Buffer.from(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
});

ipcMain.handle("release-import", async (_event, savePath) => {
  if (typeof savePath !== "string" || !allowedImports.has(savePath)) return false;
  allowedImports.delete(savePath);
  await fs.promises.unlink(savePath).catch(() => {});
  return true;
});

ipcMain.handle("open-download", (_event, savePath) => {
  if (typeof savePath !== "string" || !allowedDownloads.has(savePath)) return "";
  return shell.openPath(savePath);
});

ipcMain.handle("cover-window", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  closePopups();
  mainWindow.minimize();
  return true;
});

ipcMain.handle("close-popups", () => {
  closePopups();
  return true;
});

function fromApp(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
}

function cookieUrl(cookie) {
  const domain = String(cookie.domain || "").replace(/^\./, "");
  if (!domain || !/^[A-Za-z0-9.-]+$/.test(domain)) return "";
  const cookiePath = typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${cookie.secure ? "https" : "http"}://${domain}${cookiePath}`;
}

async function collectCookies() {
  if (!guestStarted) return [];
  const guest = session.fromPartition("persist:hush-browser");
  const rows = await guest.cookies.get({});
  return rows.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    session: cookie.session,
    expirationDate: cookie.expirationDate,
    sameSite: cookie.sameSite,
    partitionKey: cookie.partitionKey,
  }));
}

async function restoreCookies(cookies) {
  if (!Array.isArray(cookies) || !cookies.length) return;
  const guest = session.fromPartition("persist:hush-browser");
  for (const cookie of cookies) {
    try {
      const url = cookieUrl(cookie);
      if (!url || !cookie.name) continue;
      const details = {
        url,
        name: String(cookie.name),
        value: String(cookie.value || ""),
        path: cookie.path || "/",
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        sameSite: cookie.sameSite || "unspecified",
      };
      if (!cookie.hostOnly && cookie.domain) details.domain = cookie.domain;
      if (!cookie.session && typeof cookie.expirationDate === "number") details.expirationDate = cookie.expirationDate;
      if (cookie.partitionKey) details.partitionKey = cookie.partitionKey;
      await guest.cookies.set(details);
    } catch {
      /* Skip a cookie the browser will not store. */
    }
  }
}

async function releaseGuest() {
  closePopups();
  for (const contents of webContents.getAllWebContents()) {
    if (contents.getType() === "webview") {
      try {
        contents.destroy();
      } catch {
        /* The page is already closing. */
      }
    }
  }
  if (!guestStarted) return;
  const guest = session.fromPartition("persist:hush-browser");
  await guest.flushStorageData();
  await guest.cookies.flushStore();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

function requestSealedState() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(""), 2000);
    ipcMain.once("sealed-state-flush", (event, json) => {
      clearTimeout(timer);
      if (!fromApp(event)) {
        resolve("");
        return;
      }
      resolve(typeof json === "string" ? json : "");
    });
    if (!mainWindow || mainWindow.isDestroyed()) {
      clearTimeout(timer);
      resolve("");
      return;
    }
    mainWindow.webContents.send("flush-sealed-state");
  });
}

ipcMain.handle("set-browser-key", (event, rawKey, accountId) => {
  if (!fromApp(event)) return false;
  if (typeof accountId === "string") browserSeal.useSlot(accountId);
  browserSeal.setKey(rawKey);
  return true;
});

ipcMain.handle("begin-private-session", async (event) => {
  if (!fromApp(event)) throw new Error("Not signed in.");
  const opened = await browserSeal.begin();
  if (!opened.already && !guestStarted) {
    configureGuestBrowser();
    guestStarted = true;
    browserSeal.setSessionLive(true);
    await restoreCookies(opened.cookies);
    if (!opened.hadSeal) {
      const guest = session.fromPartition("persist:hush-browser");
      await guest.flushStorageData();
      await guest.cookies.flushStore();
      const cookies = await collectCookies();
      await browserSeal.sealProfile(cookies.length ? cookies : opened.cookies, { keepPlain: true });
    }
  }
  return { already: Boolean(opened.already), state: opened.state || "" };
});

ipcMain.handle("write-browser-state", async (event, json) => {
  if (!fromApp(event)) return false;
  await browserSeal.writeState(json);
  return true;
});

ipcMain.handle("save-message-file", async (event, id, bytes) => {
  if (!fromApp(event)) return false;
  try {
    await browserSeal.saveMail(id, bytes);
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
});

ipcMain.handle("read-message-file", async (event, id) => {
  if (!fromApp(event)) return null;
  try {
    return await browserSeal.readMail(id);
  } catch (error) {
    console.error(error);
    return null;
  }
});

function sealAccount(accountId) {
  browserSeal.useSlot(accountId === "vault" ? "" : accountId);
}

ipcMain.handle("list-seal-files", async (event) => {
  if (!fromApp(event)) return [];
  return browserSeal.listSeal();
});

ipcMain.handle("read-seal-file", async (event, rel) => {
  if (!fromApp(event)) return null;
  try {
    return await browserSeal.readSeal(rel);
  } catch (error) {
    console.error(error);
    return null;
  }
});

ipcMain.handle("clear-seal", async (event, accountId) => {
  if (!fromApp(event)) return false;
  sealAccount(accountId);
  await browserSeal.clearSeal();
  return true;
});

ipcMain.handle("write-seal-file", async (event, accountId, rel, bytes) => {
  if (!fromApp(event)) return false;
  sealAccount(accountId);
  await browserSeal.writeSeal(rel, bytes);
  return true;
});

ipcMain.handle("delete-message-file", async (event, id) => {
  if (!fromApp(event)) return false;
  try {
    await browserSeal.deleteMail(id);
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
});

ipcMain.handle("seal-browser", async (event, stateJson, options) => {
  if (!fromApp(event)) return false;
  if (sealing) return false;
  const opts = options && typeof options === "object" ? options : {};
  sealing = true;
  try {
    if (typeof stateJson === "string") await browserSeal.writeState(stateJson);
    const cookies = await collectCookies();
    if (opts.keepPlain) {
      if (guestStarted) {
        const guest = session.fromPartition("persist:hush-browser");
        await guest.flushStorageData();
        await guest.cookies.flushStore();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } else {
      await releaseGuest();
    }
    await browserSeal.sealProfile(cookies, { keepPlain: Boolean(opts.keepPlain) });
    if (opts.keepPlain) {
      sealing = false;
      return true;
    }
    browserSeal.clearKey();
    guestStarted = false;
    if (opts.relaunch === false) {
      sealing = false;
      return true;
    }
    if (opts.hidden) fs.writeFileSync(path.join(app.getPath("userData"), "start-hidden"), "1");
    rememberWindow();
    app.relaunch();
    app.exit(0);
    return true;
  } catch (error) {
    sealing = false;
    console.error(error);
    throw new Error("Could not encrypt browser data.");
  }
});

ipcMain.handle("relaunch-app", (event) => {
  if (!fromApp(event)) return false;
  rememberWindow();
  app.relaunch();
  app.exit(0);
  return true;
});

ipcMain.handle("wipe-browser", async (event) => {
  if (!fromApp(event)) return false;
  sealing = true;
  try {
    await releaseGuest();
    guestStarted = false;
    await browserSeal.wipeFiles();
    rememberWindow();
    app.relaunch();
    app.exit(0);
    return true;
  } finally {
    sealing = false;
  }
});

const BLOCKED_HOSTS = new Set([
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "googletagservices.com",
  "adservice.google.com",
  "adnxs.com",
  "adsrvr.org",
  "adsafeprotected.com",
  "amazon-adsystem.com",
  "casalemedia.com",
  "criteo.com",
  "criteo.net",
  "demdex.net",
  "exelator.com",
  "hotjar.com",
  "mathtag.com",
  "moatads.com",
  "omtrdc.net",
  "openx.net",
  "outbrain.com",
  "pubmatic.com",
  "quantserve.com",
  "rubiconproject.com",
  "scorecardresearch.com",
  "serving-sys.com",
  "sharethrough.com",
  "smartadserver.com",
  "taboola.com",
  "tapad.com",
  "teads.tv",
  "3lift.com",
  "triplelift.com",
  "yieldmo.com",
  "zemanta.com",
  "2mdn.net",
  "adform.net",
  "adroll.com",
  "bluekai.com",
  "krxd.net",
  "mixpanel.com",
  "segment.io",
  "segment.com",
  "newrelic.com",
  "nr-data.net",
]);
let contentBlocker = true;

function requestBlocked(rawUrl) {
  let host = "";
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  const parts = host.split(".");
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (BLOCKED_HOSTS.has(parts.slice(index).join("."))) return true;
  }
  return false;
}

ipcMain.handle("set-content-blocker", (_event, enabled) => {
  contentBlocker = enabled !== false;
  return contentBlocker;
});

ipcMain.handle("toggle-full-screen", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const next = !mainWindow.isFullScreen();
  mainWindow.setFullScreen(next);
  return next;
});

ipcMain.handle("forget-site", async (_event, pageUrl) => {
  const href = httpUrl(pageUrl);
  if (!href) return false;
  const url = new URL(href);
  const guest = session.fromPartition("persist:hush-browser");
  await guest.clearStorageData({ origin: url.origin });
  const cookies = await guest.cookies.get({ domain: url.hostname });
  await Promise.all(cookies.map((cookie) => {
    const host = String(cookie.domain || "").replace(/^\./, "");
    const protocol = cookie.secure ? "https:" : "http:";
    return guest.cookies.remove(`${protocol}//${host}${cookie.path || "/"}`, cookie.name);
  }));
  return true;
});

ipcMain.handle("show-download", (_event, savePath) => {
  if (typeof savePath !== "string" || !allowedDownloads.has(savePath)) return false;
  shell.showItemInFolder(savePath);
  return true;
});

const MAX_LIBRARY_IMAGE = 40 * 1024 * 1024;

function imageType(bytes, headerType) {
  let sniffed = "";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) sniffed = "image/jpeg";
  else if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) sniffed = "image/png";
  else if (bytes.length >= 6 && bytes.toString("ascii", 0, 3) === "GIF") sniffed = "image/gif";
  else if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") sniffed = "image/webp";
  else if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) sniffed = "image/bmp";
  else if (bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp") {
    const brand = bytes.toString("ascii", 8, 12);
    if (brand === "avif" || brand === "avis") sniffed = "image/avif";
    else if (brand === "heic" || brand === "heix" || brand === "mif1") sniffed = "image/heic";
  }
  if (sniffed) return sniffed;
  const declared = String(headerType || "").split(";")[0].trim().toLowerCase();
  return declared.startsWith("image/") ? declared : "";
}

function extensionFor(type) {
  return {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/avif": "avif",
    "image/heic": "heic",
  }[type] || "jpg";
}

function imageName(url, type) {
  let base = "file";
  try {
    const last = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    base = last.replace(/\.[a-z0-9]+$/i, "") || "file";
  } catch {
    base = "file";
  }
  base = base.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";
  return `${base}.${extensionFor(type)}`;
}

async function readRemoteImage(guest, url, pageUrl) {
  let response;
  try {
    const headers = pageUrl ? { Referer: pageUrl } : undefined;
    response = await guest.fetch(url, { headers, redirect: "follow", credentials: "include" });
  } catch {
    return { error: "Could not download that file." };
  }
  if (!response.ok) return { error: "Could not download that file." };
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > MAX_LIBRARY_IMAGE) return { error: "That file is too large to add from the browser." };
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_LIBRARY_IMAGE) return { error: "That file is too large to add from the browser." };
  const type = imageType(bytes, response.headers.get("content-type"));
  if (!type) return { error: "That file cannot be saved." };
  return { name: imageName(url, type), type, bytes };
}

ipcMain.handle("capture-browser-image", (_event, request) => {
  const url = httpUrl(request?.url);
  const pageUrl = httpUrl(request?.pageUrl);
  if (!url) return { error: "That file cannot be saved." };
  return readRemoteImage(session.fromPartition("persist:hush-browser"), url, pageUrl);
});

ipcMain.handle("read-download-image", async (_event, savePath) => {
  if (typeof savePath !== "string" || !allowedDownloads.has(savePath)) return { error: "That download is not available." };
  let bytes;
  try {
    const info = await fs.promises.stat(savePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_LIBRARY_IMAGE) {
      return { error: "That file is too large to add." };
    }
    bytes = await fs.promises.readFile(savePath);
  } catch {
    return { error: "Could not read that download." };
  }
  const type = imageType(bytes, "");
  if (!type) return { error: "Only image files can be saved this way." };
  return { name: path.basename(savePath), type, bytes };
});

function shortcutName(input) {
  if (!input || input.type !== "keyDown") return "";
  const key = String(input.key || "").toLowerCase();
  const ctrl = input.control || input.meta;
  const alt = input.alt;
  const shift = input.shift;
  if (ctrl && shift && key === "t") return "reopen-tab";
  if (ctrl && key === "t") return "new-tab";
  if (ctrl && key === "w") return "close-tab";
  if (ctrl && shift && key === "tab") return "prev-tab";
  if (ctrl && key === "tab") return "next-tab";
  if (ctrl && shift && key === "l") return "lock-hide";
  if (ctrl && key === "l") return "focus-address";
  if (ctrl && key === "d") return "bookmark";
  if (ctrl && key === "h") return "history";
  if (ctrl && key === "j") return "downloads";
  if (ctrl && key === "f") return "find";
  if ((ctrl && key === "r") || key === "f5") return "reload";
  if (alt && key === "arrowleft") return "back";
  if (alt && key === "arrowright") return "forward";
  if (ctrl && (key === "=" || key === "+")) return "zoom-in";
  if (ctrl && key === "-") return "zoom-out";
  if (ctrl && key === "0") return "zoom-reset";
  if (key === "f11") return "full-screen";
  if (ctrl && /^[1-9]$/.test(key)) return `tab-${key}`;
  return "";
}

function sendToApp(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function httpUrl(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.href;
  } catch {
    return "";
  }
}

function popupMenu(template) {
  const items = [];
  for (const item of template) {
    if (item.type === "separator") {
      if (!items.length || items[items.length - 1].type === "separator") continue;
      items.push(item);
      continue;
    }
    items.push(item);
  }
  if (items.at(-1)?.type === "separator") items.pop();
  if (!items.length || !mainWindow || mainWindow.isDestroyed()) return;
  Menu.buildFromTemplate(items).popup({ window: mainWindow });
}

function editMenuItems(contents, edit) {
  return [
    { label: "Undo", enabled: !!edit.canUndo, click: () => contents.undo() },
    { label: "Redo", enabled: !!edit.canRedo, click: () => contents.redo() },
    { type: "separator" },
    { label: "Cut", enabled: !!edit.canCut, click: () => contents.cut() },
    { label: "Copy", enabled: !!edit.canCopy, click: () => contents.copy() },
    { label: "Paste", enabled: !!edit.canPaste, click: () => contents.paste() },
    { label: "Delete", enabled: !!edit.canDelete, click: () => contents.delete() },
    { type: "separator" },
    { label: "Select all", enabled: !!edit.canSelectAll, click: () => contents.selectAll() },
  ];
}

async function sendElementImage(contents, params) {
  const x = Math.round(Number(params.x));
  const y = Math.round(Number(params.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    sendToApp("browser-save-image", { error: "That file cannot be saved." });
    return;
  }
  let result = null;
  try {
    result = await contents.executeJavaScript(
      `(async () => {
        const node = document.elementFromPoint(${x}, ${y});
        const image = node && node.closest ? node.closest("img") : null;
        const src = image && (image.currentSrc || image.src);
        if (!src || src.startsWith("http://") || src.startsWith("https://")) return null;
        const response = await fetch(src);
        if (!response.ok) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.byteLength || bytes.byteLength > ${MAX_LIBRARY_IMAGE}) return null;
        return { type: (response.headers.get("content-type") || "").split(";")[0], bytes };
      })()`,
      true
    );
  } catch {
    sendToApp("browser-save-image", { error: "Could not read that file." });
    return;
  }
  const raw = result && result.bytes ? Buffer.from(result.bytes) : null;
  const type = raw ? imageType(raw, result.type) : "";
  if (!raw || !type) {
    sendToApp("browser-save-image", { error: "Could not read that file." });
    return;
  }
  sendToApp("browser-save-image", { name: `file.${extensionFor(type)}`, type, bytes: raw });
}

function showContextMenu(contents, params) {
  const edit = params.editFlags || {};
  const link = httpUrl(params.linkURL);
  const source = httpUrl(params.srcURL);
  const selected = typeof params.selectionText === "string" ? params.selectionText.trim() : "";
  const template = [];
  const onPage = isGuestPage(contents);

  if (params.misspelledWord && Array.isArray(params.dictionarySuggestions)) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 6)) {
      template.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    if (params.dictionarySuggestions.length) template.push({ type: "separator" });
  }

  if (link) {
    template.push(
      { label: "Open link in new tab", click: () => sendToApp("browser-open-tab", link) },
      { label: "Copy link address", click: () => clipboard.writeText(link) },
      { label: "Save link as…", click: () => contents.downloadURL(link) },
      { type: "separator" }
    );
  }

  if (params.mediaType === "image" && (source || params.hasImageContents)) {
    template.push({
      label: "Save image",
      click: () => {
        if (source) sendToApp("browser-save-image", { url: source, pageUrl: httpUrl(params.pageURL) });
        else void sendElementImage(contents, params);
      },
    });
    if (source) template.push({ label: "Open image in new tab", click: () => sendToApp("browser-open-tab", source) });
    if (source) template.push({ label: "Save image as…", click: () => contents.downloadURL(source) });
    if (params.hasImageContents) template.push({ label: "Copy image", click: () => contents.copyImageAt(params.x, params.y) });
    if (source) template.push({ label: "Copy image address", click: () => clipboard.writeText(source) });
    template.push({ type: "separator" });
  } else if (params.mediaType === "video" || params.mediaType === "audio") {
    const kind = params.mediaType === "video" ? "video" : "audio";
    if (params.mediaType === "video") {
      template.push({
        label: "Save video",
        enabled: Boolean(source),
        click: () => {
          if (source) sendToApp("browser-save-media", { url: source, contentsId: contents.id });
        },
      });
    }
    if (source) {
      template.push(
        { label: `Open ${kind} in new tab`, click: () => sendToApp("browser-open-tab", source) },
        { label: `Save ${kind} as…`, click: () => contents.downloadURL(source) },
        { label: `Copy ${kind} address`, click: () => clipboard.writeText(source) }
      );
    } else if (params.mediaType === "video") {
      template.push({ label: "This player does not offer a video file", enabled: false });
    }
    if (params.mediaType === "video") {
      template.push(
        { label: "Picture in picture", click: () => sendToApp("browser-media-action", { action: "pip", contentsId: contents.id }) },
        { label: "Full screen", click: () => sendToApp("browser-media-action", { action: "fullscreen", contentsId: contents.id }) }
      );
    }
    template.push({ type: "separator" });
  }

  if (params.isEditable) {
    template.push(...editMenuItems(contents, edit));
  } else if (selected) {
    const preview = selected.replace(/\s+/g, " ");
    const shown = preview.length > 32 ? `${preview.slice(0, 32)}…` : preview;
    template.push(
      { label: "Copy", enabled: !!edit.canCopy, click: () => contents.copy() },
      {
        label: `Search the web for “${shown}”`,
        click: () => sendToApp("browser-open-tab", `https://www.google.com/search?q=${encodeURIComponent(selected)}`),
      },
      { type: "separator" }
    );
  }

  const targeted = link || params.mediaType === "image" || params.mediaType === "video" || params.mediaType === "audio" || params.isEditable;
  if (onPage && !targeted) {
    const history = contents.navigationHistory;
    template.push(
      { label: "Back", enabled: history.canGoBack(), click: () => history.goBack() },
      { label: "Forward", enabled: history.canGoForward(), click: () => history.goForward() },
      { label: "Reload", click: () => contents.reload() }
    );
  } else if (!onPage && !params.isEditable && !selected) {
    return;
  }

  popupMenu(template);
}

function isGuestPage(contents) {
  if (!contents || contents.isDestroyed()) return false;
  if (contents.getType() === "webview") return true;
  return Boolean(mainWindow && !mainWindow.isDestroyed() && contents.id !== mainWindow.webContents.id);
}

function guestUrlAllowed(url) {
  if (!url || url === "about:blank") return true;
  return /^https?:/i.test(url);
}

function popupSize(features) {
  const size = { width: 500, height: 720 };
  for (const part of String(features || "").split(",")) {
    const [rawKey, rawValue] = part.split("=");
    const key = String(rawKey || "").trim();
    const value = Number(rawValue);
    if (!Number.isFinite(value)) continue;
    if (key === "width") size.width = Math.min(1200, Math.max(320, Math.round(value)));
    if (key === "height") size.height = Math.min(1000, Math.max(360, Math.round(value)));
  }
  return size;
}

function closePopups() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win !== mainWindow && !win.isDestroyed()) win.close();
  }
}

function preparePopup(child) {
  if (!child || child.isDestroyed()) return;
  const pinTitle = (event) => {
    if (event) event.preventDefault();
    if (!child.isDestroyed()) child.setTitle("Notes");
  };
  child.setTitle("Notes");
  child.on("page-title-updated", pinTitle);
  const popupContents = child.webContents;
  popupContents.setWindowOpenHandler((details) => openGuestWindow(details));
  popupContents.on("context-menu", (event, params) => {
    event.preventDefault();
    showContextMenu(popupContents, params);
  });
  popupContents.on("will-navigate", (event, url) => {
    if (!guestUrlAllowed(url)) event.preventDefault();
  });
  popupContents.on("will-redirect", (event, url) => {
    if (!guestUrlAllowed(url)) event.preventDefault();
  });
  popupContents.on("did-create-window", (next) => preparePopup(next));
}

function openGuestWindow(details) {
  const url = details.url || "";
  if (url && !guestUrlAllowed(url)) return { action: "deny" };
  const asTab = details.disposition === "foreground-tab" || details.disposition === "background-tab";
  if (asTab && /^https?:/i.test(url)) {
    sendToApp("browser-open-tab", url);
    return { action: "deny" };
  }
  const size = popupSize(details.features);
  return {
    action: "allow",
    overrideBrowserWindowOptions: {
      width: size.width,
      height: size.height,
      minWidth: 320,
      minHeight: 360,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      autoHideMenuBar: true,
      backgroundColor: "#ffffff",
      title: "Notes",
      icon: path.join(APP_ROOT, "icon.png"),
    },
  };
}

function lockNavigation(contents) {
  const guest = contents.getType() === "webview";
  contents.on("context-menu", (event, params) => {
    if (guest || isGuestPage(contents)) event.preventDefault();
    showContextMenu(contents, params);
  });
  if (guest) {
    contents.setWindowOpenHandler((details) => openGuestWindow(details));
    contents.on("did-create-window", (child) => preparePopup(child));
    contents.on("before-input-event", (event, input) => {
      const name = shortcutName(input);
      if (!name) return;
      event.preventDefault();
      sendToApp("browser-shortcut", name);
    });
  }
  const allow = (url) => {
    if (guest) return guestUrlAllowed(url);
    return url.startsWith("hush://app/");
  };
  contents.on("will-navigate", (event, url) => {
    if (!allow(url)) event.preventDefault();
  });
  contents.on("will-redirect", (event, url) => {
    if (!allow(url)) event.preventDefault();
  });
}

function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function rememberWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.getNormalBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized: mainWindow.isMaximized(),
      minimized: mainWindow.isMinimized(),
      focused: mainWindow.isFocused(),
    }));
  } catch (error) {
    console.error(error);
  }
}

function takeWindowState() {
  const file = windowStateFile();
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.rmSync(file, { force: true });
    const width = Number(data && data.width);
    const height = Number(data && data.height);
    const x = Number(data && data.x);
    const y = Number(data && data.y);
    if (![width, height, x, y].every((value) => Number.isFinite(value))) return null;
    if (width < 320 || height < 240 || width > 16000 || height > 16000) return null;
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      maximized: data.maximized === true,
      minimized: data.minimized === true,
      focused: data.focused === true,
    };
  } catch (error) {
    console.error(error);
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    return null;
  }
}

function createWindow() {
  const remembered = takeWindowState();
  mainWindow = new BrowserWindow({
    width: remembered ? remembered.width : 1280,
    height: remembered ? remembered.height : 840,
    x: remembered ? remembered.x : undefined,
    y: remembered ? remembered.y : undefined,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: "#101318",
    title: "Notes",
    autoHideMenuBar: false,
    icon: path.join(APP_ROOT, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      spellcheck: false,
    },
  });

  lockNavigation(mainWindow.webContents);
  mainWindow.on("page-title-updated", (event) => {
    event.preventDefault();
    mainWindow.setTitle("Notes");
  });
  mainWindow.webContents.on("did-fail-load", (_event, code, description, url) => {
    console.error(`Notes failed to load ${url}: ${code} ${description}`);
  });
  const hiddenFlag = path.join(app.getPath("userData"), "start-hidden");
  const startHidden = fs.existsSync(hiddenFlag);
  if (startHidden) fs.rmSync(hiddenFlag, { force: true });
  mainWindow.once("ready-to-show", () => {
    const stayBack = Boolean(remembered && !remembered.focused);
    if (stayBack) mainWindow.setFocusable(false);
    if (stayBack) mainWindow.showInactive();
    else mainWindow.show();
    if (remembered && remembered.maximized) mainWindow.maximize();
    if (startHidden || (remembered && remembered.minimized)) mainWindow.minimize();
    if (stayBack) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setFocusable(true);
      }, 200);
      return;
    }
    if (startHidden || (remembered && remembered.minimized)) return;
    setTimeout(() => { void checkForUpdates(false); }, 1200);
  });
  mainWindow.on("close", () => closePopups());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadURL("hush://app/index.html");
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() === "webview") lockNavigation(contents);
  });

  app.whenReady().then(() => {
    app.configureHostResolver({
      enableBuiltInResolver: true,
      secureDnsMode: "secure",
      secureDnsServers: [
        "https://dns.mullvad.net/dns-query",
        "https://dns10.quad9.net/dns-query",
      ],
    });
    const appPermissions = new Set(["media", "clipboard-sanitized-write", "clipboard-read"]);
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => appPermissions.has(permission));
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(appPermissions.has(permission));
    });
    browserSeal.prepareStorage();
    protocol.handle("hush", serveApp);
    installMenu();
    createWindow();
  });

  app.on("before-quit", (event) => {
    if (sealing || !browserSeal.hasKey()) return;
    event.preventDefault();
    sealing = true;
    void (async () => {
      try {
        const json = await requestSealedState();
        if (json) await browserSeal.writeState(json);
        const cookies = await collectCookies();
        await releaseGuest();
        await browserSeal.sealProfile(cookies, { keepPlain: false });
        browserSeal.clearKey();
        guestStarted = false;
        app.exit(0);
      } catch (error) {
        sealing = false;
        console.error(error);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("app-notice", "Could not encrypt browser data, so Notes stayed open.");
        }
      }
    })();
  });

  app.on("window-all-closed", () => app.quit());
}

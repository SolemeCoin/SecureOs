const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = __dirname;
const electronDir = path.join(root, "node_modules", "electron");
const exeName = process.platform === "win32" ? "electron.exe" : "electron";
const keepAlive = setInterval(() => {}, 1000);

function finish(code) {
  clearInterval(keepAlive);
  process.exit(code);
}

async function main() {
  const packageJson = path.join(electronDir, "package.json");
  if (!fs.existsSync(packageJson)) {
    console.error("The desktop shell package is not installed.");
    finish(1);
  }
  const { downloadArtifact } = require("@electron/get");
  const version = require(packageJson).version;
  const checksums = require(path.join(electronDir, "checksums.json"));
  const zip = await downloadArtifact({
    version,
    artifactName: "electron",
    checksums,
    platform: process.platform,
    arch: process.arch,
  });
  const dest = path.join(electronDir, "dist");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const unpacked = spawnSync("tar", ["-xf", zip, "-C", dest], { stdio: "inherit" });
  if (unpacked.error) console.error(unpacked.error.message);
  if (unpacked.status !== 0) {
    console.error("Could not unpack the desktop shell.");
    finish(unpacked.status || 1);
  }
  const exe = path.join(dest, exeName);
  if (!fs.existsSync(exe)) {
    console.error("The desktop shell archive did not contain the program.");
    finish(1);
  }
  fs.writeFileSync(path.join(electronDir, "path.txt"), exeName);
  console.log("Desktop shell ready.");
  finish(0);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  finish(1);
});

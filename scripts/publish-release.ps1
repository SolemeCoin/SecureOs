$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$pkg = Get-Content -Raw -LiteralPath (Join-Path $root "package.json") | ConvertFrom-Json
$version = [string]$pkg.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "The version must look like 1.2.3." }
$tag = "v$version"
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
$dist = Join-Path $root "dist"
if (Test-Path -LiteralPath $dist) { Remove-Item -LiteralPath $dist -Recurse -Force }
npm run pack
if ($LASTEXITCODE -ne 0) { throw "The executable was not built." }
$exe = Join-Path $dist "Notes-$version.exe"
$source = Join-Path $dist "Notes-$version-source.zip"
if (-not (Test-Path -LiteralPath $exe)) { throw "Notes-$version.exe was not created." }
git archive --format=zip --output $source HEAD
if (-not (Test-Path -LiteralPath $source)) { throw "The source archive was not created." }
gh release upload $tag $exe $source --repo SolemeCoin/SecureOs --clobber
if ($LASTEXITCODE -ne 0) { throw "The release files were not uploaded." }
Write-Host "Uploaded Notes-$version.exe and Notes-$version-source.zip to $tag"

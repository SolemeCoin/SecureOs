$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json"
$lts = $null
foreach ($item in $index) {
  if ($item.lts -ne $false) {
    $lts = $item
    break
  }
}
if ($null -eq $lts) { exit 1 }

$arch = "x64"
if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64") {
  $arch = "arm64"
}

$version = $lts.version
$msi = Join-Path $env:TEMP "node-$version-$arch.msi"
$uri = "https://nodejs.org/dist/$version/node-$version-$arch.msi"
Invoke-WebRequest -Uri $uri -OutFile $msi

$proc = Start-Process -FilePath msiexec.exe -ArgumentList "/i", $msi, "/qn", "/norestart" -Wait -PassThru
Remove-Item $msi -Force -ErrorAction SilentlyContinue
if ($proc.ExitCode -eq 3010) { exit 0 }
exit $proc.ExitCode

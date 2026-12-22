# Builds deployer-agent for Linux servers from Windows (same as `make` on Linux/macOS).
#   .\build.ps1            -> bin\deployer-agent-linux-amd64, bin\deployer-agent-linux-arm64
param([string]$Version = "0.41.0")
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
go mod tidy
$env:CGO_ENABLED = "0"
$env:GOOS = "linux"
go vet ./...
foreach ($arch in "amd64", "arm64") {
  $env:GOARCH = $arch
  go build -buildvcs=false -ldflags "-s -w -X main.version=$Version" -o "bin/deployer-agent-linux-$arch" .
  if ($LASTEXITCODE -ne 0) { throw "build failed for $arch" }
}
Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED
# The control plane reads this to offer "Update agent" on servers running an older version.
[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot "bin/version.txt"), $Version)
Write-Host "Built agent $Version in apps/agent/bin"

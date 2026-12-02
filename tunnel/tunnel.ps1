# Publishes this dashboard for testing through the existing frp tunnel server (ctl.remote.varion.one):
#   https://<name>.remote.varion.one     -> the dashboard (API port, which also serves the built web app)
#   https://<name>api.remote.varion.one  -> the agent endpoint, which client servers dial
# Runs in the foreground; Ctrl+C stops it. Uses the frpc.exe already downloaded for vec-core-admin's tunnel and
# writes nothing outside this folder.
#
# Token: put the shared tunnel token in tunnel\.token (gitignored) or the VARION_TUNNEL_TOKEN environment variable.
param(
  [string]$Name = "vecdeploy",
  [int]$WebPort = 4000,
  [int]$AgentPort = 4001,
  [string]$Frpc = "D:\Files\Varion\vims\vec-core-admin\tunnel\bin\frpc.exe",
  [string]$Server = "ctl.remote.varion.one",
  [int]$ServerPort = 7000
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$token = $env:VARION_TUNNEL_TOKEN
if (-not $token -and (Test-Path .token)) { $token = (Get-Content .token -Raw).Trim() }
if (-not $token) { throw "No tunnel token. Put it in $PSScriptRoot\.token or set VARION_TUNNEL_TOKEN." }
if (-not (Test-Path $Frpc)) { throw "frpc.exe not found at $Frpc. Pass -Frpc <path>." }

New-Item -ItemType Directory -Force generated | Out-Null
$config = @"
serverAddr = "$Server"
serverPort = $ServerPort
auth.method = "token"
auth.token = "$token"
loginFailExit = false
log.level = "info"
transport.tcpMux = true
transport.poolCount = 4
transport.heartbeatInterval = 10
transport.heartbeatTimeout = 30

[[proxies]]
name = "$Name-web"
type = "http"
localIP = "127.0.0.1"
localPort = $WebPort
subdomain = "$Name"

[[proxies]]
name = "$Name-api"
type = "http"
localIP = "127.0.0.1"
localPort = $AgentPort
subdomain = "${Name}api"
"@
$path = Join-Path $PSScriptRoot "generated\frpc.toml"
# frpc reads UTF-8 without a BOM; PowerShell 5.1's -Encoding utf8 would add one.
[System.IO.File]::WriteAllText($path, $config, (New-Object System.Text.UTF8Encoding $false))

Write-Host "Dashboard: https://$Name.remote.varion.one"
Write-Host "Agents:    wss://${Name}api.remote.varion.one/agent/ws"
& $Frpc -c $path

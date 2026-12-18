# Publishes this dashboard through an frp server of your own (frps with subdomain_host set to -Domain):
#   https://<name>.<domain>     -> the dashboard (API port, which also serves the built web app)
#   https://<name>api.<domain>  -> the agent endpoint, which servers dial
# Runs in the foreground; Ctrl+C stops it. Writes nothing outside this folder. To be replaced by a Cloudflare Tunnel
# (docs/CONVERSION.md, step 3).
#
# Token: put the frps auth token in tunnel\.token (gitignored) or the DEPLOYER_TUNNEL_TOKEN environment variable.
param(
  [Parameter(Mandatory)][string]$Server,
  [Parameter(Mandatory)][string]$Domain,
  [Parameter(Mandatory)][string]$Frpc,
  [string]$Name = "deployer",
  [int]$WebPort = 4100,
  [int]$AgentPort = 4101,
  [int]$ServerPort = 7000
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$token = $env:DEPLOYER_TUNNEL_TOKEN
if (-not $token -and (Test-Path .token)) { $token = (Get-Content .token -Raw).Trim() }
if (-not $token) { throw "No tunnel token. Put it in $PSScriptRoot\.token or set DEPLOYER_TUNNEL_TOKEN." }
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

Write-Host "Dashboard: https://$Name.$Domain"
Write-Host "Agents:    wss://${Name}api.$Domain/agent/ws"
& $Frpc -c $path

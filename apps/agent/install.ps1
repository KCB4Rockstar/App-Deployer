# Installs vec-agent on a Windows machine at a client's site. Served by the control plane, which fills in its own URL.
# Run in PowerShell as Administrator:
#   & ([scriptblock]::Create((irm __CONTROL_PLANE__/agent/install.ps1))) -Token <token>
#
# What it does, and safe to run again:
#   1. Turns on WSL 2 if it isn't (that needs one restart: run this again afterwards) and updates WSL.
#   2. Creates its own Ubuntu 24.04 called "vec" (from Canonical's WSL image, checked against its SHA256SUMS), separate
#      from any other WSL distro on the machine, with systemd on.
#   3. Installs the same vec-agent the cloud servers run, inside "vec".
#   4. Adds a startup task that keeps "vec" running without anyone logged in.
#   5. With WSL's default networking (Windows 10), allows WSL to reach this machine's own apps on ports 1000-1099 and
#      3015-3114, so the tunnel can publish apps run by Windows (pm2). Only from the WSL network adapter.
# It doesn't touch the apps already running on this machine, other WSL distros, or Docker Desktop.
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Distro = "vec",
  # Optional cap on WSL's memory, in GB (writes %USERPROFILE%\.wslconfig only if there isn't one yet).
  [int]$MemoryGB = 0
)
$ErrorActionPreference = "Stop"
$ControlPlane = "__CONTROL_PLANE__"
$env:WSL_UTF8 = "1" # wsl.exe prints UTF-16 otherwise

function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Wsl {
  # Runs wsl.exe and throws on failure, with its output.
  $out = & wsl.exe @args 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "wsl $($args -join ' ') failed ($LASTEXITCODE): $($out.Trim())" }
  return ($out -replace "`0", "")
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Run PowerShell as Administrator (right-click, Run as administrator), then run this again." }
if ($Token -notmatch '^[A-Za-z0-9_-]{16,200}$') { throw "That doesn't look like an agent token. Copy the command from the dashboard again." }
if ($Distro -notmatch '^[A-Za-z0-9-]{1,32}$') { throw "Invalid distro name" }
$build = [int](Get-CimInstance Win32_OperatingSystem).BuildNumber
if ($build -lt 19041) { throw "WSL 2 needs Windows 10 version 2004 (build 19041) or later. This machine is build $build." }

# ---- 1. WSL itself
Step "Checking WSL"
& wsl.exe --status *> $null
if ($LASTEXITCODE -ne 0) {
  Step "Turning on WSL (Windows features: Virtual Machine Platform and WSL)"
  & wsl.exe --install --no-distribution
  if ($LASTEXITCODE -ne 0) { throw "Turning on WSL failed. Check that virtualization is enabled in the BIOS, then run this again." }
  Write-Host ""
  Write-Host "WSL is on, but Windows needs a restart to finish. Restart this machine, then run the same command again." -ForegroundColor Yellow
  exit 0
}
Step "Updating WSL (systemd support needs a recent WSL)"
& wsl.exe --update
& wsl.exe --set-default-version 2 *> $null

# ---- 2. The vec distro
$distros = (Wsl --list --quiet) -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ }
if ($distros -notcontains $Distro) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
  $base = "https://cloud-images.ubuntu.com/wsl/releases/24.04/current"
  $file = "ubuntu-noble-wsl-$arch-wsl.rootfs.tar.gz"
  $root = Join-Path $env:ProgramData "vec"
  $dir = Join-Path $root "wsl\$Distro"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $tar = Join-Path $root $file
  Step "Downloading Ubuntu 24.04 for WSL ($file)"
  $ProgressPreference = "SilentlyContinue" # the progress bar makes Invoke-WebRequest very slow in PowerShell 5
  Invoke-WebRequest "$base/$file" -OutFile $tar -UseBasicParsing
  $sums = (Invoke-WebRequest "$base/SHA256SUMS" -UseBasicParsing).Content
  $want = ($sums -split "`n" | Where-Object { $_ -match ([regex]::Escape($file) + '\s*$') } | ForEach-Object { ($_ -split '\s+')[0] }) | Select-Object -First 1
  $got = (Get-FileHash $tar -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $got -ne $want.ToLower()) { Remove-Item $tar -Force; throw "The Ubuntu image doesn't match Canonical's checksum. Nothing was installed." }
  Step "Creating the $Distro distro in $dir"
  Wsl --import $Distro $dir $tar --version 2 | Out-Null
  Remove-Item $tar -Force
} else {
  Step "The $Distro distro already exists; keeping it"
}

Step "Turning on systemd in $Distro"
Wsl -d $Distro -u root -- sh -c "printf '[boot]\nsystemd=true\n\n[user]\ndefault=root\n\n[interop]\nenabled=true\nappendWindowsPath=false\n' > /etc/wsl.conf" | Out-Null
& wsl.exe --terminate $Distro *> $null
Start-Sleep -Seconds 2
$state = (Wsl -d $Distro -u root -- sh -c "systemctl is-system-running --wait 2>/dev/null || true").Trim()
if ($state -notmatch "running|degraded") { throw "systemd didn't start in $Distro (state: $state). Run: wsl --update, then this again." }

# ---- 3. The agent
Step "Installing vec-agent in $Distro"
$install = "command -v curl >/dev/null || (apt-get -q update && apt-get -q -y install curl ca-certificates) && curl -fsSL $ControlPlane/agent/install.sh | bash -s -- --token $Token"
& wsl.exe -d $Distro -u root -- bash -c $install
if ($LASTEXITCODE -ne 0) { throw "Installing the agent failed (see above)." }

# ---- 4. Keep the distro running at startup, with nobody logged in
Step "Adding the startup task that keeps $Distro running"
$taskName = "VEC agent ($Distro)"
$action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d $Distro -u root --exec /usr/bin/sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

# ---- 5. Let WSL reach this machine's own apps (WSL's default NAT networking)
$wslAdapter = Get-NetAdapter -IncludeHidden -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "vEthernet (WSL*" } | Select-Object -First 1
if ($wslAdapter) {
  $ruleName = "VEC: WSL to local apps"
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    Step "Allowing WSL to reach this machine's apps on ports 1000-1099 and 3015-3114 (WSL adapter only)"
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
      -LocalPort @("1000-1099", "3015-3114") -InterfaceAlias $wslAdapter.Name | Out-Null
  }
}

# ---- optional memory cap
if ($MemoryGB -gt 0) {
  $cfg = Join-Path $env:USERPROFILE ".wslconfig"
  if (Test-Path $cfg) {
    Write-Host "Keeping the existing $cfg (set memory= in it yourself if needed)."
  } else {
    [System.IO.File]::WriteAllText($cfg, "[wsl2]`r`nmemory=${MemoryGB}GB`r`n")
    Write-Host "WSL memory capped at $MemoryGB GB ($cfg). It applies after: wsl --shutdown"
  }
}

Write-Host ""
Write-Host "Done. The agent runs in WSL ($Distro) and connects to $ControlPlane." -ForegroundColor Green
Write-Host "It shows as online on the server's page in the dashboard within a minute. Add the client's tunnel name there."

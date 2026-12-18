# Installs deployer-agent on a Windows machine at a client's site. Served by the control plane, which fills in its own URL.
# Run in PowerShell as Administrator:
#   & ([scriptblock]::Create((irm __CONTROL_PLANE__/agent/install.ps1))) -Token <token>
#
# What it does, and safe to run again:
#   1. Turns on WSL 2 if it isn't (that needs one restart: run this again afterwards) and updates WSL.
#   2. Creates its own Ubuntu 24.04 called "deployer" (from Canonical's WSL image, checked against its SHA256SUMS), separate
#      from any other WSL distro on the machine, with systemd on.
#   3. Installs the same deployer-agent the cloud servers run, inside "deployer".
#   4. Adds a startup task that keeps "deployer" running without anyone logged in.
#   On Windows 11 it turns on WSL's mirrored networking, unless %USERPROFILE%\.wslconfig already sets one or Docker
#   Desktop is installed (the file is backed up first, and only missing settings are added).
#   5. With WSL's default networking (Windows 10), allows WSL to reach this machine's own apps on ports 1000-1099 and
#      3015-3114, so the tunnel can publish apps run by Windows (pm2). Only from the WSL network adapter.
# It doesn't touch the apps already running on this machine, other WSL distros, or Docker Desktop.
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Distro = "deployer",
  # Optional cap on WSL's memory, in GB (added to %USERPROFILE%\.wslconfig unless a limit is already set there).
  [int]$MemoryGB = 0,
  # auto: mirrored networking on Windows 11 unless .wslconfig already sets one or Docker Desktop is installed.
  [ValidateSet("auto", "mirrored", "keep")][string]$Networking = "auto",
  # Optional: Canonical's Ubuntu 24.04 WSL image (ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz) already copied to this
  # machine, for sites whose internet is too slow to download 340 MB. It's checked against Canonical's checksum.
  [string]$Image = ""
)
$ErrorActionPreference = "Stop"
$ControlPlane = "__CONTROL_PLANE__"
$env:WSL_UTF8 = "1" # wsl.exe prints UTF-16 otherwise

function Get-WslDistros([switch]$Running) {
  # Names of the WSL distros (or only the running ones). wsl.exe fails when there are none, which here means an empty list.
  $ErrorActionPreference = "Continue" # see Test-Wsl
  $a = @("--list", "--quiet"); if ($Running) { $a += "--running" }
  $out = (& wsl.exe @a 2>$null | Out-String) -replace "`0", ""
  if ($LASTEXITCODE -ne 0) { return @() }
  return @($out -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Wsl {
  # Runs wsl.exe and throws on failure, with its output. Windows PowerShell 5.1 would otherwise stop at the first line
  # wsl.exe writes to stderr, before the exit code and the full message are known.
  $ErrorActionPreference = "Continue"
  $out = & wsl.exe @args 2>&1 | ForEach-Object { "$_" } | Out-String
  if ($LASTEXITCODE -ne 0) { throw "wsl $($args -join ' ') failed ($LASTEXITCODE): $($out.Trim())" }
  return ($out -replace "`0", "")
}
function Test-Wsl {
  # Runs wsl.exe silently and returns its exit code. Its output is discarded here, not redirected under "Stop": Windows
  # PowerShell 5.1 turns a redirected stderr line ("WSL is not installed") into an error that ends the script.
  $ErrorActionPreference = "Continue"
  & wsl.exe @args 2>&1 | Out-Null
  return $LASTEXITCODE
}
function Get-WslFeatures {
  # The two Windows features WSL 2 needs, with their state (Enabled, Disabled, EnablePending).
  $r = [ordered]@{}
  foreach ($f in @("VirtualMachinePlatform", "Microsoft-Windows-Subsystem-Linux")) {
    $r[$f] = "$((Get-WindowsOptionalFeature -Online -FeatureName $f).State)"
  }
  return $r
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Run PowerShell as Administrator (right-click, Run as administrator), then run this again." }
if ($Token -notmatch '^[A-Za-z0-9_-]{16,200}$') { throw "That doesn't look like an agent token. Copy the command from the dashboard again." }
if ($Distro -notmatch '^[A-Za-z0-9-]{1,32}$') { throw "Invalid distro name" }
$build = [int](Get-CimInstance Win32_OperatingSystem).BuildNumber
if ($build -lt 19041) { throw "WSL 2 needs Windows 10 version 2004 (build 19041) or later. This machine is build $build." }

# ---- 1. WSL itself
Step "Checking WSL"
if ((Test-Wsl --status) -ne 0) {
  $features = Get-WslFeatures
  $off = @($features.Keys | Where-Object { $features[$_] -notin @("Enabled", "EnablePending") })
  $pending = @($features.Keys | Where-Object { $features[$_] -eq "EnablePending" })
  if ($off.Count) {
    Step "Turning on WSL (Windows features: Virtual Machine Platform and WSL)"
    $ok = $false
    try { & wsl.exe --install --no-distribution; $ok = ($LASTEXITCODE -eq 0) } catch { $ok = $false }
    if (-not $ok) {
      # Older Windows 10 builds have a wsl.exe without --install (or without --no-distribution): turn the features on directly.
      Write-Host "wsl --install isn't available here; turning on the Windows features directly."
      foreach ($f in $off) {
        Step "Turning on the Windows feature $f"
        Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart | Out-Null
      }
    }
    Write-Host ""
    Write-Host "WSL is turned on, but Windows needs a restart to finish. Restart this machine, then run the same command again." -ForegroundColor Yellow
    exit 0
  }
  if ($pending.Count) {
    Write-Host ""
    Write-Host "$($pending -join ' and ') finishes turning on when Windows restarts. Restart this machine, then run the same command again." -ForegroundColor Yellow
    exit 0
  }
  # The features are on but WSL itself (its Linux kernel / the WSL app) isn't installed yet: install it.
  Step "Installing WSL"
  $ErrorActionPreference = "Continue"
  & wsl.exe --update
  if ((Test-Wsl --status) -ne 0) { & wsl.exe --update --web-download }
  if ((Test-Wsl --status) -ne 0) { & wsl.exe --install --no-distribution --web-download }
  $ErrorActionPreference = "Stop"
  if ((Test-Wsl --status) -ne 0) {
    throw "WSL couldn't be installed. Run: wsl --install --no-distribution, restart this machine, then run this again."
  }
}
Step "Updating WSL (systemd support needs a recent WSL)"
$ErrorActionPreference = "Continue"
& wsl.exe --update
$ErrorActionPreference = "Stop"
Test-Wsl --set-default-version 2 | Out-Null

# WSL 2 runs Ubuntu in a small virtual machine. That needs two Windows features (the wsl command can be installed
# without them) and virtualization turned on in the BIOS/UEFI.
Step "Checking virtualization"
$needRestart = @()
foreach ($f in @("VirtualMachinePlatform", "Microsoft-Windows-Subsystem-Linux")) {
  $state = (Get-WindowsOptionalFeature -Online -FeatureName $f).State
  if ($state -eq "Enabled") { continue }
  if ($state -ne "EnablePending") {
    Step "Turning on the Windows feature $f"
    Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart | Out-Null
  }
  $needRestart += $f
}
if ($needRestart) {
  Write-Host ""
  Write-Host "Turned on $($needRestart -join ' and '). Windows needs a restart to finish. Restart this machine, then run the same command again." -ForegroundColor Yellow
  exit 0
}
$hypervisor = (Get-CimInstance Win32_ComputerSystem).HypervisorPresent
if (-not $hypervisor) {
  $firmware = (Get-CimInstance Win32_Processor | Select-Object -First 1).VirtualizationFirmwareEnabled
  if (-not $firmware) {
    throw "Virtualization is turned off in this machine's BIOS/UEFI, and WSL 2 needs it. Restart into the BIOS setup and turn on 'SVM Mode' (AMD) or 'Intel Virtualization Technology (VT-x)', then run this again. Nothing else was changed."
  }
  # No hypervisorlaunchtype line means the default (Auto).
  $launch = $null
  $line = try { & bcdedit /enum "{current}" 2>$null | Select-String -Pattern 'hypervisorlaunchtype\s+(\S+)' | Select-Object -First 1 } catch { $null }
  if ($line) { $launch = $line.Matches[0].Groups[1].Value }
  if ($launch -and $launch -ne "Auto") {
    throw "Windows is set not to start its hypervisor (hypervisorlaunchtype is $launch), which WSL 2 needs. Something else may have switched it off on purpose (older VirtualBox or VMware). If that's fine, run: bcdedit /set hypervisorlaunchtype auto, restart, then run this again."
  }
  Write-Host "Windows' hypervisor isn't running yet. If creating the distro fails below, restart this machine and run this again." -ForegroundColor Yellow
}

# ---- WSL settings in %USERPROFILE%\.wslconfig: only adds settings that aren't there, never changes one that is
$wslConfig = Join-Path $env:USERPROFILE ".wslconfig"
$wslText = if (Test-Path $wslConfig) { [System.IO.File]::ReadAllText($wslConfig) } else { "" }
function Get-WslSetting($key) {
  $m = [regex]::Match($wslText, "(?im)^[ \t]*$([regex]::Escape($key))[ \t]*=[ \t]*(\S+)")
  if ($m.Success) { return $m.Groups[1].Value } else { return $null }
}
$want = [ordered]@{}
# Mirrored networking (Windows 11 22H2 and later): WSL reaches apps run by Windows itself on 127.0.0.1, including apps
# that only listen on localhost, which WSL's default networking can't reach. Not with Docker Desktop, which runs in WSL
# too and is set up for the default networking.
$dockerDesktop = Test-Path (Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe")
$current = Get-WslSetting "networkingMode"
if ($Networking -eq "auto") {
  $Networking = if ($build -ge 22621 -and -not $dockerDesktop -and -not $current) { "mirrored" } else { "keep" }
}
if ($Networking -eq "mirrored" -and -not $current) { $want["networkingMode"] = "mirrored" }
if ($current) { Write-Host "Keeping WSL's networking as set in $wslConfig ($current)." }
elseif ($Networking -ne "mirrored") { Write-Host "WSL keeps its default networking. Apps run by Windows need to listen on all addresses (not only localhost) to be published." }
if ($MemoryGB -gt 0) {
  if (Get-WslSetting "memory") { Write-Host "Keeping the memory limit already set in $wslConfig." } else { $want["memory"] = "${MemoryGB}GB" }
}
# With mirrored networking, Windows itself (a browser on this machine) reaches what WSL serves at this machine's own
# network address only with hostAddressLoopback, an [experimental] setting.
$wantExp = [ordered]@{}
if (($want["networkingMode"] -eq "mirrored" -or $current -eq "mirrored") -and -not (Get-WslSetting "hostAddressLoopback")) {
  $wantExp["hostAddressLoopback"] = "true"
}
function Add-WslSettings($lines, $section, $settings) {
  if (-not $settings.Count) { return }
  $new = [string[]]@($settings.Keys | ForEach-Object { "$_=$($settings[$_])" })
  $at = -1
  for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match "^\s*\[$section\]\s*$") { $at = $i; break } }
  if ($at -ge 0) { $lines.InsertRange($at + 1, $new) }
  else { if ($lines.Count) { $lines.Add("") }; $lines.Add("[$section]"); $lines.AddRange($new) }
}
if ($want.Count -or $wantExp.Count) {
  $all = @($want.Keys | ForEach-Object { "$_=$($want[$_])" }) + @($wantExp.Keys | ForEach-Object { "$_=$($wantExp[$_])" })
  Step "Setting $($all -join ', ') in $wslConfig"
  $lines = New-Object 'System.Collections.Generic.List[string]'
  if ($wslText.Trim()) { $lines.AddRange([string[]]($wslText.TrimEnd() -split "\r?\n")) }
  if ($wslText) { Copy-Item $wslConfig "$wslConfig.bak-$(Get-Date -Format yyyyMMddHHmmss)" }
  Add-WslSettings $lines "wsl2" $want
  Add-WslSettings $lines "experimental" $wantExp
  [System.IO.File]::WriteAllText($wslConfig, (($lines -join "`r`n").TrimEnd() + "`r`n"))
  # WSL reads .wslconfig when it starts. Restart it now only if nothing else runs in it.
  $running = Get-WslDistros -Running | Where-Object { $_ -ne $Distro }
  if ($running) {
    Write-Host "Other WSL distros are running ($($running -join ', ')), so WSL wasn't restarted. The settings apply after the next Windows restart." -ForegroundColor Yellow
  } else {
    & wsl.exe --shutdown
  }
}

# ---- 2. The deployer distro
$distros = Get-WslDistros
if ($distros -notcontains $Distro) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
  $base = "https://cloud-images.ubuntu.com/wsl/releases/24.04/current"
  $file = "ubuntu-noble-wsl-$arch-wsl.rootfs.tar.gz"
  $root = Join-Path $env:ProgramData "deployer"
  $dir = Join-Path $root "wsl\$Distro"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $ProgressPreference = "SilentlyContinue" # the progress bar makes Invoke-WebRequest very slow in PowerShell 5

  # Canonical's checksum first (a small file), so an image already here can be checked before downloading anything.
  # Saved to a file and read as text: Canonical serves SHA256SUMS without a content type, which Windows PowerShell 5.1
  # would otherwise return as raw bytes.
  $sumsFile = Join-Path $root "SHA256SUMS"
  Invoke-WebRequest "$base/SHA256SUMS" -OutFile $sumsFile -UseBasicParsing
  $sums = Get-Content $sumsFile -Raw
  Remove-Item $sumsFile -Force
  $want = ($sums -split "`r?`n" | Where-Object { $_ -match ('[\s*]' + [regex]::Escape($file) + '\s*$') } | ForEach-Object { ($_.Trim() -split '\s+')[0] }) | Select-Object -First 1
  if ($want -notmatch '^[0-9a-fA-F]{64}$') { throw "Couldn't find the checksum for $file in Canonical's SHA256SUMS. Nothing was installed." }
  function Test-Image($path) { (Test-Path $path) -and ((Get-FileHash $path -Algorithm SHA256).Hash.ToLower() -eq $want.ToLower()) }

  if ($Image) {
    # An image brought to this machine (USB stick, network share), for sites whose internet is too slow for 340 MB.
    if (-not (Test-Path $Image)) { throw "$Image doesn't exist." }
    Step "Checking $Image against Canonical's checksum"
    if (-not (Test-Image $Image)) { throw "$Image isn't Canonical's $file (its checksum differs). Download that exact file from $base/ and try again. Nothing was installed." }
    $tar = (Resolve-Path $Image).Path
    $keepTar = $true
  } else {
    $tar = Join-Path $root $file
    $keepTar = $false
    if (Test-Image $tar) {
      Step "Ubuntu image already downloaded"
    } else {
      $curl = Join-Path $env:SystemRoot "System32\curl.exe"
      if (-not (Test-Path $curl)) { throw "curl.exe isn't on this machine (Windows 10 1803 or later has it). Copy the image here and use -Image <path> instead." }
      Step "Downloading Ubuntu 24.04 for WSL ($file, about 340 MB)"
      Write-Host "On a slow connection this takes a while. If it stops or this window closes, run the same command again: it continues where it left off."
      # curl continues a partial file (-C -), gives up on a stalled connection after 2 minutes, and is retried here.
      $stuck = 0
      for ($i = 1; $i -le 50; $i++) {
        $before = if (Test-Path $tar) { (Get-Item $tar).Length } else { 0 }
        & $curl -fL -C - --connect-timeout 30 --speed-limit 1 --speed-time 120 -# -o $tar "$base/$file"
        if ($LASTEXITCODE -eq 0) { break }
        if (Test-Image $tar) { break } # already complete (the server refuses to continue a finished file)
        $after = if (Test-Path $tar) { (Get-Item $tar).Length } else { 0 }
        if ($after -le $before) { $stuck++ } else { $stuck = 0 }
        if ($stuck -ge 3) {
          # Three tries without a byte more: the partial file is probably unusable, so start it again once.
          Write-Host "No progress after 3 tries; starting the download from the beginning." -ForegroundColor Yellow
          Remove-Item $tar -Force -ErrorAction SilentlyContinue
          $stuck = 0
        }
        Write-Host "The download was interrupted (curl exit $LASTEXITCODE). Continuing in 15 seconds (try $i of 50)..." -ForegroundColor Yellow
        Start-Sleep -Seconds 15
      }
      if (-not (Test-Image $tar)) {
        Remove-Item $tar -Force -ErrorAction SilentlyContinue
        throw "The Ubuntu image couldn't be downloaded completely, or doesn't match Canonical's checksum. Run this again to retry, or copy the file here and use -Image <path>. Nothing was installed."
      }
    }
  }
  Step "Creating the $Distro distro in $dir"
  try {
    Wsl --import $Distro $dir $tar --version 2 | Out-Null
  } catch {
    if ("$_" -match "HCS_E_SERVICE_NOT_AVAILABLE|virtualization|HCS_E_HYPERV_NOT_INSTALLED") {
      throw "WSL couldn't start its virtual machine. Restart this machine (Windows features turned on earlier finish on a restart) and run this again; the downloaded Ubuntu is kept. If it still fails, check that virtualization (SVM on AMD, VT-x on Intel) is on in the BIOS. Details: $_"
    }
    throw
  }
  if (-not $keepTar) { Remove-Item $tar -Force }
} else {
  Step "The $Distro distro already exists; keeping it"
}

Step "Turning on systemd in $Distro"
Wsl -d $Distro -u root -- sh -c "printf '[boot]\nsystemd=true\n\n[user]\ndefault=root\n\n[interop]\nenabled=true\nappendWindowsPath=false\n' > /etc/wsl.conf" | Out-Null
Test-Wsl --terminate $Distro | Out-Null
Start-Sleep -Seconds 2
$state = (Wsl -d $Distro -u root -- sh -c "systemctl is-system-running --wait 2>/dev/null || true").Trim()
if ($state -notmatch "running|degraded") { throw "systemd didn't start in $Distro (state: $state). Run: wsl --update, then this again." }

# ---- 3. The agent
Step "Installing deployer-agent in $Distro"
$install = "command -v curl >/dev/null || (apt-get -q update && apt-get -q -y install curl ca-certificates) && curl -fsSL $ControlPlane/agent/install.sh | bash -s -- --token $Token"
& wsl.exe -d $Distro -u root -- bash -c $install
if ($LASTEXITCODE -ne 0) { throw "Installing the agent failed (see above)." }

# ---- 4. Keep the distro running at startup, with nobody logged in
Step "Adding the startup task that keeps $Distro running"
$taskName = "Deployer agent ($Distro)"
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
  $ruleName = "Deployer: WSL to local apps"
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    Step "Allowing WSL to reach this machine's apps on ports 1000-1099 and 3015-3114 (WSL adapter only)"
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
      -LocalPort @("1000-1099", "3015-3114") -InterfaceAlias $wslAdapter.Name | Out-Null
  }
}

Write-Host ""
Write-Host "Done. The agent runs in WSL ($Distro) and connects to $ControlPlane." -ForegroundColor Green
Write-Host "It shows as online on the server's page in the dashboard within a minute. Add the client's tunnel name there."

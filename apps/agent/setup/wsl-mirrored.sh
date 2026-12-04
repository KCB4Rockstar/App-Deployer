#!/usr/bin/env bash
# Turns on WSL's mirrored networking (Windows 11 22H2 and later), so containers on this machine's network reach what
# Windows itself serves on localhost, such as its Postgres. It sets networkingMode=mirrored in the Windows user's
# %USERPROFILE%\.wslconfig (backed up first; any other setting is kept), then restarts WSL so it applies: a one-off
# Windows scheduled task (outside WSL, which the restart stops) runs `wsl --shutdown` and starts the agent's startup
# task again. Apps run by Windows (pm2 for Windows) keep running throughout. WSL isn't restarted while another WSL
# distro runs; then it applies when Windows next restarts.
set -euo pipefail

if [ ! -e /proc/sys/fs/binfmt_misc/WSLInterop ] && [ ! -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then
  echo "This isn't WSL on Windows." >&2
  exit 1
fi
if [ -z "${WSL_INTEROP:-}" ]; then
  WSL_INTEROP=$(ls -t /run/WSL/*_interop 2>/dev/null | head -n1 || true)
  export WSL_INTEROP
fi
ps=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
[ -x "$ps" ] || { echo "Windows PowerShell isn't at $ps" >&2; exit 1; }
distro="${WSL_DISTRO_NAME:-vec}"
case "$distro" in *[!A-Za-z0-9._-]*) echo "Unexpected WSL distro name" >&2; exit 1 ;; esac

script=$(cat <<'PS'
$ErrorActionPreference = 'Stop'
$distro = '__DISTRO__'
$cfg = Join-Path $env:USERPROFILE '.wslconfig'
if (Test-Path (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe')) {
  throw "Docker Desktop is installed. It runs in WSL too and is set up for WSL's default networking, so this is left alone."
}
$build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
if ($build -lt 22621) { throw "Mirrored networking needs Windows 11 22H2 or later (this is build $build)." }
$text = if (Test-Path $cfg) { [IO.File]::ReadAllText($cfg) } else { '' }
$m = [regex]::Match($text, '(?im)^[ \t]*networkingMode[ \t]*=[ \t]*(\S+)')
if ($m.Success -and $m.Groups[1].Value -eq 'mirrored') {
  Write-Output "$cfg already sets networkingMode=mirrored."
} else {
  if ($text) {
    $bak = "$cfg.bak-$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $cfg $bak
    Write-Output "Backed up $cfg to $bak"
  }
  if ($m.Success) {
    Write-Output "Changing networkingMode=$($m.Groups[1].Value) to mirrored"
    $text = $text.Remove($m.Index, $m.Length).Insert($m.Index, 'networkingMode=mirrored')
  } else {
    $lines = [Collections.Generic.List[string]]($text -split "\r?\n")
    $at = -1
    for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match '^\s*\[wsl2\]\s*$') { $at = $i; break } }
    if ($at -ge 0) { $lines.Insert($at + 1, 'networkingMode=mirrored') }
    else { if ($text.Trim()) { $lines.Add('') }; $lines.Add('[wsl2]'); $lines.Add('networkingMode=mirrored') }
    $text = ($lines -join "`r`n").TrimEnd() + "`r`n"
  }
  [IO.File]::WriteAllText($cfg, $text)
  Write-Output "Set networkingMode=mirrored in $cfg"
}

$env:WSL_UTF8 = '1'
$others = @(((& wsl.exe -l --running -q 2>$null | Out-String) -replace "`0", '') -split "\r?\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne $distro })
if ($others.Count) {
  Write-Output "Other WSL distros are running ($($others -join ', ')), so WSL isn't restarted now. It applies when Windows next restarts."
  exit 0
}
$task = "VEC agent ($distro)"
$agentTask = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if (-not $agentTask) {
  Write-Output "There's no '$task' startup task to bring the agent back, so WSL isn't restarted now. It applies when Windows next restarts."
  exit 0
}
try {
  $name = 'VEC restart WSL'
  $cmd = "Start-Sleep 15; wsl.exe --shutdown; Start-Sleep 10; Start-ScheduledTask -TaskName '$task'; Unregister-ScheduledTask -TaskName '$name' -Confirm:`$false"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"$cmd`""
  Register-ScheduledTask -TaskName $name -Action $action -Principal $agentTask.Principal -Force | Out-Null
  Start-ScheduledTask -TaskName $name
  Write-Output "WSL restarts in about 15 seconds to apply it. The agent and this machine's containers and tunnel are back about a minute later; apps run by Windows keep running."
} catch {
  Write-Output "Couldn't schedule WSL's restart ($($_.Exception.Message)). It applies when Windows next restarts, or after running 'wsl --shutdown' on Windows and then starting the '$task' scheduled task."
}
PS
)
script=${script//__DISTRO__/$distro}
encoded=$(printf '%s' "$script" | iconv -f UTF-8 -t UTF-16LE | base64 -w0)
cd /mnt/c/
"$ps" -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "$encoded" | tr -d '\r'

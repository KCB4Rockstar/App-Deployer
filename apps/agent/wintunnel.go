//go:build linux

package main

// Tunnels set up by hand on Windows before (vec-core-admin/tunnel/install.ps1 -Install): a Windows scheduled task
// VarionTunnel-<name>, run as SYSTEM, that starts frpc.exe -c "<folder>\generated\frpc-<name>.toml". Inside WSL the
// agent lists them next to the systemd ones and can take one over the same way: it stops and disables the task (not
// deleting it, so it can be turned back on) and publishes the same names from deployer-tunnel.

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

const winPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"

var (
	reWinTunnelTask = regexp.MustCompile(`^VarionTunnel-[a-z0-9-]{1,60}$`)
	reWinTaskConfig = regexp.MustCompile(`-c\s+"?([^"]+?)"?\s*$`)
)

// winPS runs a PowerShell script on Windows, passed encoded so nothing in it is reinterpreted on the way.
func winPS(ctx context.Context, timeout time.Duration, script string) ([]byte, error) {
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		binary.LittleEndian.PutUint16(b[i*2:], c)
	}
	return winRunFor(ctx, timeout, winPowerShell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", base64.StdEncoding.EncodeToString(b))
}

type winTunnelTask struct {
	Task  string `json:"task"`
	State string `json:"state"`
	Args  string `json:"args"`
}

// The scheduled tasks are read at most every 5 minutes (PowerShell is slow to start), and again after a take-over.
var winTunnelCache struct {
	sync.Mutex
	at    time.Time
	tasks []winTunnelTask
}

func windowsTunnelTasks(ctx context.Context) []winTunnelTask {
	winTunnelCache.Lock()
	defer winTunnelCache.Unlock()
	if !winTunnelCache.at.IsZero() && time.Since(winTunnelCache.at) < 5*time.Minute {
		return winTunnelCache.tasks
	}
	out, err := winPS(ctx, 30*time.Second, `$ErrorActionPreference = 'SilentlyContinue'
$t = @(Get-ScheduledTask -TaskName 'VarionTunnel-*' | ForEach-Object {
  $a = @($_.Actions)[0]
  [pscustomobject]@{task = $_.TaskName; state = [string]$_.State; args = [string]$a.Arguments}
})
ConvertTo-Json -Compress -InputObject $t`)
	var tasks []winTunnelTask
	if err == nil {
		raw := strings.TrimSpace(string(out))
		if i := strings.Index(raw, "["); i >= 0 {
			raw = raw[i:]
		}
		if json.Unmarshal([]byte(raw), &tasks) != nil {
			tasks = nil
		}
	}
	winTunnelCache.at, winTunnelCache.tasks = time.Now(), tasks
	return tasks
}

// winTaskConfig is the frpc config a task runs, as this Linux sees it.
func winTaskConfig(t winTunnelTask) string {
	if m := reWinTaskConfig.FindStringSubmatch(strings.TrimSpace(t.Args)); m != nil {
		return linuxPath(m[1])
	}
	return ""
}

// windowsLegacyTunnels lists the VarionTunnel-<name> tasks, with the ports their configs publish.
func windowsLegacyTunnels(ctx context.Context) []LegacyTunnel {
	if !onWSL() {
		return nil
	}
	var out []LegacyTunnel
	for _, t := range windowsTunnelTasks(ctx) {
		if !reWinTunnelTask.MatchString(t.Task) {
			continue
		}
		l := LegacyTunnel{Unit: t.Task, Name: strings.TrimPrefix(t.Task, "VarionTunnel-"), Active: t.State == "Running", Windows: true}
		if conf := winTaskConfig(t); conf != "" {
			l.FrontendPort, l.BackendPort = legacyPorts(conf, l.Name)
		}
		out = append(out, l)
	}
	return out
}

// windowsLegacyExtra: what the task's config publishes besides <name>-web and <name>-api.
func windowsLegacyExtra(ctx context.Context, task string) ([]string, error) {
	for _, t := range windowsTunnelTasks(ctx) {
		if t.Task != task {
			continue
		}
		conf := winTaskConfig(t)
		if conf == "" {
			return nil, fmt.Errorf("couldn't find the config %s runs", task)
		}
		return configExtraProxies(conf, strings.TrimPrefix(task, "VarionTunnel-"))
	}
	return nil, fmt.Errorf("the Windows task %s isn't there", task)
}

// stopWindowsTunnel stops and disables the task, and ends any frpc.exe still running its config.
func stopWindowsTunnel(ctx context.Context, task string) error {
	if !reWinTunnelTask.MatchString(task) {
		return fmt.Errorf("invalid task %q", task)
	}
	conf := "frpc-" + strings.TrimPrefix(task, "VarionTunnel-") + ".toml"
	out, err := winPS(ctx, 90*time.Second, `$ErrorActionPreference = 'Stop'
Stop-ScheduledTask -TaskName '`+task+`'
Disable-ScheduledTask -TaskName '`+task+`' | Out-Null
Get-CimInstance Win32_Process -Filter "Name='frpc.exe'" | Where-Object { $_.CommandLine -like '*`+conf+`*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 2`)
	winTunnelCache.Lock()
	winTunnelCache.at = time.Time{}
	winTunnelCache.Unlock()
	if err != nil {
		return fmt.Errorf("%w %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

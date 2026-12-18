//go:build linux

package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf16"
)

const winPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"

// winPS runs a PowerShell script on Windows, passed encoded so nothing in it is reinterpreted on the way.
func winPS(ctx context.Context, timeout time.Duration, script string) ([]byte, error) {
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		binary.LittleEndian.PutUint16(b[i*2:], c)
	}
	return winRunFor(ctx, timeout, winPowerShell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", base64.StdEncoding.EncodeToString(b))
}

// Windows' Hyper-V firewall for local network access in WSL (from 0.32.0). With WSL's mirrored networking, what WSL
// serves sits behind a firewall of its own on Windows, which blocks connections from other devices on the network by
// default: Caddy listened on the port, the machine itself could open it, and nothing else on the site's network could.
// Each local access port gets an inbound rule for WSL (Deployer-LAN-<port>), removed again when the port is given up.
// Making a rule needs an administrator on Windows; when Windows refuses, the port still works on the machine itself
// and the log says what to run by hand.

// The id Windows gives WSL's virtual machines in the Hyper-V firewall.
const wslVMCreatorID = "{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}"

func winFirewallRule(port int) string { return fmt.Sprintf("Deployer-LAN-%d", port) }

func winFirewallPS(ctx context.Context, script string) (string, error) {
	out, err := winPS(ctx, 90*time.Second, script)
	return strings.TrimSpace(strings.ReplaceAll(string(out), "\r", "")), err
}

// winFirewallCommand is what a person runs (PowerShell as administrator) when the agent can't make the rule.
func winFirewallCommand(port int) string {
	return fmt.Sprintf(`New-NetFirewallHyperVRule -Name "%s" -DisplayName "VEC local network access (port %d)" -Direction Inbound -VMCreatorId '%s' -Protocol TCP -LocalPorts %d`,
		winFirewallRule(port), port, wslVMCreatorID, port)
}

// openWinFirewall lets other devices on the network reach a port WSL serves. Never fails local access: a problem is
// written to out with the command to run by hand.
func openWinFirewall(ctx context.Context, port int, out io.Writer) {
	if !onWSL() {
		return
	}
	name := winFirewallRule(port)
	script := fmt.Sprintf(`$ErrorActionPreference = 'Stop'
if (-not (Get-Command New-NetFirewallHyperVRule -ErrorAction SilentlyContinue)) { 'unsupported'; exit 0 }
if (Get-NetFirewallHyperVRule -Name '%s' -ErrorAction SilentlyContinue) { 'exists'; exit 0 }
New-NetFirewallHyperVRule -Name '%s' -DisplayName 'VEC local network access (port %d)' -Direction Inbound -VMCreatorId '%s' -Protocol TCP -LocalPorts %d | Out-Null
'added'`, name, name, port, wslVMCreatorID, port)
	res, err := winFirewallPS(ctx, script)
	switch {
	case err != nil:
		fmt.Fprintf(out, "! Couldn't open port %d in Windows' firewall for WSL, so other devices may not reach it (%s).\n", port, firstLine(err.Error()))
		fmt.Fprintf(out, "  Run this in PowerShell as administrator on this machine:\n  %s\n", winFirewallCommand(port))
	case strings.HasSuffix(res, "added"):
		fmt.Fprintf(out, "Opened port %d in Windows' firewall for WSL (rule %s)\n", port, name)
	case strings.HasSuffix(res, "exists"):
		fmt.Fprintf(out, "Port %d is open in Windows' firewall for WSL (rule %s)\n", port, name)
	default:
		// Windows without the Hyper-V firewall (before Windows 11 22H2): its ordinary firewall applies, if anything.
	}
}

// closeWinFirewall removes the rule openWinFirewall made for a port. Quietly does nothing when there's none.
func closeWinFirewall(ctx context.Context, port int, out io.Writer) {
	if !onWSL() {
		return
	}
	name := winFirewallRule(port)
	script := fmt.Sprintf(`if (-not (Get-Command Remove-NetFirewallHyperVRule -ErrorAction SilentlyContinue)) { exit 0 }
if (Get-NetFirewallHyperVRule -Name '%s' -ErrorAction SilentlyContinue) { Remove-NetFirewallHyperVRule -Name '%s'; 'removed' }`, name, name)
	res, err := winFirewallPS(ctx, script)
	if err != nil {
		fmt.Fprintf(out, "! Couldn't remove Windows' firewall rule %s (%s); remove it by hand: Remove-NetFirewallHyperVRule -Name %s\n", name, firstLine(err.Error()), name)
		return
	}
	if strings.HasSuffix(res, "removed") {
		fmt.Fprintf(out, "Closed port %d in Windows' firewall (rule %s)\n", port, name)
	}
}

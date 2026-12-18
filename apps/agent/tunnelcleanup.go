//go:build linux

package main

// Removing a hand-installed tunnel once it has been taken over (cleanupLegacyTunnel, from 0.16.2). Taking over only
// stops and disables the old service, so it could be switched back on; once the agent's tunnel is serving its names,
// this removes the old service (or Windows scheduled task) and what the old installer (vec-core-admin/tunnel) made in
// its folder: generated/ (configs with the token, logs), bin/ (its frpc), .token and tunnel*.json. The installer's
// own files (install scripts, template, README) are kept: they may be part of a vec-core-admin checkout, and without
// a token they can't start a tunnel again by being re-run.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type cleanupTunnelSpec struct {
	Unit string `json:"unit"`
}

func cleanupLegacyTunnel(ctx context.Context, s cleanupTunnelSpec, out io.Writer) error {
	windows := reWinTunnelTask.MatchString(s.Unit)
	if !windows && !reLegacyUnit.MatchString(s.Unit) {
		return fmt.Errorf("invalid unit %q", s.Unit)
	}
	var name, conf string
	if windows {
		name = strings.TrimPrefix(s.Unit, "VarionTunnel-")
		resetWinTunnelCache()
		var task *winTunnelTask
		for _, t := range windowsTunnelTasks(ctx) {
			if t.Task == s.Unit {
				task = &t
				break
			}
		}
		if task == nil {
			return fmt.Errorf("the Windows task %s isn't there", s.Unit)
		}
		if task.State == "Running" {
			return fmt.Errorf("%s is still running; take it over first", s.Unit)
		}
		conf = winTaskConfig(*task)
	} else {
		name = strings.TrimPrefix(s.Unit, "varion-tunnel-")
		if unitActive(ctx, s.Unit) {
			return fmt.Errorf("%s is still running; take it over first", s.Unit)
		}
		conf, _ = legacyUnitConfig(s.Unit)
	}

	// Only once the agent's own tunnel serves both names, so removing the old one can't leave the site unpublished.
	if !unitActive(ctx, tunnelUnit) {
		return errors.New("the agent's tunnel (deployer-tunnel) isn't running, so the old one is kept")
	}
	proxies, err := frpcProxies(ctx)
	if err != nil {
		return fmt.Errorf("couldn't read the agent's tunnel status, so the old one is kept: %w", err)
	}
	for _, want := range []string{name + "-web", name + "-api"} {
		ok := false
		for _, p := range proxies {
			ok = ok || (p.Name == want && p.Status == "running")
		}
		if !ok {
			return fmt.Errorf("the agent's tunnel isn't serving %s yet, so the old one is kept", want)
		}
	}

	// 1. The service or task.
	if windows {
		fmt.Fprintf(out, "Removing Windows' scheduled task %s\n", s.Unit)
		res, err := winPS(ctx, 60*time.Second, `$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName '`+s.Unit+`' -Confirm:$false`)
		resetWinTunnelCache()
		if err != nil {
			return fmt.Errorf("couldn't remove %s: %w %s", s.Unit, err, strings.TrimSpace(string(res)))
		}
	} else {
		fmt.Fprintf(out, "Removing %s.service\n", s.Unit)
		_, _ = run(ctx, 30*time.Second, "systemctl", "disable", s.Unit)
		if err := os.Remove("/etc/systemd/system/" + s.Unit + ".service"); err != nil && !os.IsNotExist(err) {
			return err
		}
		_, _ = run(ctx, 30*time.Second, "systemctl", "daemon-reload")
		_, _ = run(ctx, 30*time.Second, "systemctl", "reset-failed", s.Unit)
	}

	// 2. The installer's folder: only when the config is where that installer puts it, next to its template.
	folder := ""
	if conf != "" && filepath.Base(conf) == "frpc-"+name+".toml" && filepath.Base(filepath.Dir(conf)) == "generated" {
		folder = filepath.Dir(filepath.Dir(conf))
		if _, err := os.Stat(filepath.Join(folder, "frpc.toml.template")); err != nil {
			folder = ""
		}
	}
	if folder == "" {
		fmt.Fprintf(out, "Its config (%s) isn't in an installer folder this recognises, so no files were removed.\n", orUnknown(conf))
		return nil
	}
	var failed []string
	remove := func(path string, all bool) {
		if _, err := os.Lstat(path); err != nil {
			return
		}
		var err error
		if all {
			err = os.RemoveAll(path)
		} else {
			err = os.Remove(path)
		}
		if err != nil {
			failed = append(failed, fmt.Sprintf("%s (%v)", path, err))
			return
		}
		fmt.Fprintf(out, "Removed %s\n", path)
	}
	gen := filepath.Join(folder, "generated")
	remove(conf, false)
	logs, _ := filepath.Glob(filepath.Join(gen, "frpc-"+name+".*log*"))
	more, _ := filepath.Glob(filepath.Join(gen, "frpc-"+name+".log*"))
	for _, l := range append(logs, more...) {
		remove(l, false)
	}
	if others, _ := filepath.Glob(filepath.Join(gen, "frpc-*.toml")); len(others) > 0 {
		fmt.Fprintf(out, "Other tunnels' configs are still in %s, so the shared frpc, token and settings in %s are kept.\n", gen, folder)
	} else {
		remove(gen, true)
		remove(filepath.Join(folder, "bin"), true)
		remove(filepath.Join(folder, ".token"), false)
		settings, _ := filepath.Glob(filepath.Join(folder, "tunnel*.json"))
		for _, f := range settings {
			if filepath.Base(f) != "tunnel.example.json" {
				remove(f, false)
			}
		}
		fmt.Fprintf(out, "Kept the installer's own files in %s (scripts, template, README); without a token they can't start a tunnel.\n", folder)
	}
	if len(failed) > 0 {
		return fmt.Errorf("the old service is gone, but these couldn't be removed: %s", strings.Join(failed, ", "))
	}
	return nil
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}

func resetWinTunnelCache() {
	winTunnelCache.Lock()
	winTunnelCache.at = time.Time{}
	winTunnelCache.Unlock()
}

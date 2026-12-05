//go:build linux

package main

import (
	"context"
	"embed"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// The setup scripts are compiled into the agent. The control plane can only name a step; it can't send a script.
//
//go:embed setup/*.sh
var setupScripts embed.FS

// setupOrder is the order steps run in when several are asked for at once.
// caddy-local and meilisearch-local are the local-machine versions (see hostmode.go).
var setupOrder = []string{"wsl-mirrored", "updates", "swap", "print", "docker", "caddy", "caddy-local", "meilisearch", "meilisearch-local"}

func isSetupStep(name string) bool {
	for _, s := range setupOrder {
		if s == name {
			return true
		}
	}
	return false
}

// ---- checks, reported with every inventory

func collectSetup(ctx context.Context) []SetupCheck {
	checks := []SetupCheck{checkUpdates(), checkSwap(), checkPrint(ctx), checkDocker(ctx), checkCaddy(ctx), checkMeili(ctx), checkLocal(ctx, "caddy-local", "vec-caddy"), checkLocal(ctx, "meilisearch-local", "vec-meili")}
	if isWSL() {
		checks = append(checks, checkMirrored(ctx))
	}
	return checks
}

// checkMirrored: inside WSL, whether WSL runs with mirrored networking, so that containers on the host's network
// reach what Windows itself serves on localhost (Postgres for a client moved from pm2 for Windows).
func checkMirrored(ctx context.Context) SetupCheck {
	if wslNetworkingMode(ctx) == "mirrored" {
		return check("wsl-mirrored", "done", "")
	}
	if _, err := os.Stat("/mnt/c/Program Files/Docker/Docker/Docker Desktop.exe"); err == nil {
		return check("wsl-mirrored", "blocked", "Docker Desktop is installed on Windows. It runs in WSL too and is set up for WSL's default networking, so this is left alone.")
	}
	if env, err := winEcho(ctx, "USERPROFILE"); err == nil && env["USERPROFILE"] != "" {
		if b, err := os.ReadFile(linuxPath(env["USERPROFILE"]) + "/.wslconfig"); err == nil && reMirroredSet.Match(b) {
			return check("wsl-mirrored", "missing", "Set in .wslconfig; it applies once WSL restarts.")
		}
	}
	return check("wsl-mirrored", "missing", "WSL uses its default (NAT) networking: containers here can't reach Postgres or other apps that Windows serves on its own localhost.")
}

var reMirroredSet = regexp.MustCompile(`(?im)^[ \t]*networkingMode[ \t]*=[ \t]*mirrored\b`)

// wslNetworkingMode is "mirrored" or "nat" as WSL itself reports it (wslinfo, WSL 2.0.9 and later), or "".
func wslNetworkingMode(ctx context.Context) string {
	out, err := run(ctx, 10*time.Second, "wslinfo", "--networking-mode")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// checkLocal: a local machine's Caddy or Meilisearch, running on the host's network (see hostmode.go).
func checkLocal(ctx context.Context, step, container string) SetupCheck {
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{.HostConfig.NetworkMode}} {{.State.Running}}", container)
	if err != nil && strings.Contains(err.Error(), "executable file not found") {
		return check(step, "missing", "Needs Docker first.")
	}
	switch strings.TrimSpace(string(out)) {
	case "host true":
		if hostNet() {
			return check(step, "done", "")
		}
	case "host false":
		return check(step, "missing", "Installed but stopped.")
	case "vec true", "vec false":
		return check(step, "blocked", "This machine runs the cloud-server version.")
	}
	return check(step, "missing", "")
}

func checkMeili(ctx context.Context) SetupCheck {
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{.State.Running}}", "vec-meili")
	if err == nil && strings.TrimSpace(string(out)) == "true" {
		return check("meilisearch", "done", "")
	}
	if err != nil && strings.Contains(err.Error(), "executable file not found") {
		return check("meilisearch", "missing", "Needs Docker first.")
	}
	return check("meilisearch", "missing", "")
}

// checkUpdates: whether Ubuntu's automatic updates can restart pm2 or Docker (and with them every app) on their own.
func checkUpdates() SetupCheck {
	if _, err := os.Stat("/etc/needrestart"); err != nil {
		return check("updates", "done", "")
	}
	if _, err := os.Stat("/etc/needrestart/conf.d/90-vec.conf"); err != nil {
		return check("updates", "missing", "Automatic updates can restart pm2 or Docker, and every app with them, at a random time of day.")
	}
	return check("updates", "done", "")
}

// printPackages: what the print service's headless browser needs (setup/print.sh installs them). Each may carry
// Ubuntu 24.04's t64 suffix instead.
var printPackages = []string{"libgbm1", "libnss3", "libatk1.0-0", "libatk-bridge2.0-0", "libcups2", "libxkbcommon0", "libxcomposite1", "libxdamage1", "libxfixes3", "libxrandr2", "libpango-1.0-0", "libcairo2", "libasound2", "libxshmfence1", "fonts-liberation", "fonts-dejavu-core"}

func checkPrint(ctx context.Context) SetupCheck {
	installed := func(p string) bool {
		b, err := run(ctx, 10*time.Second, "dpkg-query", "-W", "-f=${db:Status-Abbrev}", p)
		return err == nil && strings.HasPrefix(string(b), "ii")
	}
	var missing []string
	for _, p := range printPackages {
		if !installed(p) && !installed(p+"t64") {
			missing = append(missing, p)
		}
	}
	if len(missing) == 0 {
		return check("print", "done", "")
	}
	return check("print", "missing", fmt.Sprintf("%d of the print service's libraries and fonts aren't installed: %s.", len(missing), strings.Join(missing, ", ")))
}

func check(step, state string, detail string) SetupCheck {
	return SetupCheck{Step: step, State: state, Detail: strPtr(detail)}
}

func checkSwap() SetupCheck {
	b, _ := os.ReadFile("/proc/swaps")
	if lines := strings.Split(strings.TrimSpace(string(b)), "\n"); len(lines) > 1 {
		return check("swap", "done", "")
	}
	var st syscall.Statfs_t
	if syscall.Statfs("/", &st) == nil && st.Bavail*uint64(st.Bsize) < 6<<30 {
		return check("swap", "blocked", "Less than 6 GB free on /.")
	}
	return check("swap", "missing", "No swap. A 2 GB swap file keeps deploys from being killed when memory is tight.")
}

func checkDocker(ctx context.Context) SetupCheck {
	if _, err := run(ctx, 10*time.Second, "docker", "version", "--format", "{{.Server.Version}}"); err != nil {
		return check("docker", "missing", "Docker isn't installed or isn't running.")
	}
	var missing []string
	if _, err := run(ctx, 10*time.Second, "docker", "compose", "version"); err != nil {
		missing = append(missing, "the compose plugin")
	}
	if _, err := run(ctx, 10*time.Second, "docker", "network", "inspect", "vec"); err != nil {
		missing = append(missing, "the vec network")
	}
	if _, err := os.Stat("/opt/vec/deployments"); err != nil {
		missing = append(missing, "/opt/vec")
	}
	if out, err := run(ctx, 10*time.Second, "docker", "info", "--format", "{{.LiveRestoreEnabled}}"); err == nil && strings.TrimSpace(string(out)) != "true" {
		missing = append(missing, "live-restore (so containers keep running when Docker restarts)")
	}
	if len(missing) > 0 {
		return check("docker", "missing", "Docker is installed but needs "+strings.Join(missing, ", ")+".")
	}
	return check("docker", "done", "")
}

func checkCaddy(ctx context.Context) SetupCheck {
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{.State.Running}}", "vec-caddy")
	if err == nil && strings.TrimSpace(string(out)) == "true" {
		return check("caddy", "done", "")
	}
	// Ports 80/443 held by something other than Docker (nginx, today) mean Caddy can't start. Moving a server from
	// nginx to Caddy is its own step later, done once its sites have been imported.
	ports := listeningPorts(ctx)
	for pid, ps := range ports {
		for _, p := range ps {
			if p != 80 && p != 443 {
				continue
			}
			name := readFirstLine(fmt.Sprintf("/proc/%d/comm", pid))
			if name == "docker-proxy" {
				continue
			}
			return check("caddy", "blocked", fmt.Sprintf("Port %d is used by %s. Moving this server off it is a separate step.", p, name))
		}
	}
	if err != nil && strings.Contains(err.Error(), "executable file not found") {
		return check("caddy", "missing", "Needs Docker first.")
	}
	return check("caddy", "missing", "")
}

// ---- running steps

// runSetup runs the asked-for steps in the standard order, streaming their output, and stops at the first failure.
func runSetup(ctx context.Context, steps []string, out io.Writer) error {
	want := map[string]bool{}
	for _, s := range steps {
		if !isSetupStep(s) {
			return fmt.Errorf("unknown setup step %q", s)
		}
		want[s] = true
	}
	for _, step := range setupOrder {
		if !want[step] {
			continue
		}
		fmt.Fprintf(out, "\n### %s\n", step)
		script, err := setupScripts.ReadFile("setup/" + step + ".sh")
		if err != nil {
			return err
		}
		stepCtx, cancel := context.WithTimeout(ctx, 30*time.Minute)
		cmd := exec.CommandContext(stepCtx, "bash", "-s")
		cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
		cmd.Stdin = strings.NewReader(string(script))
		cmd.Stdout = out
		cmd.Stderr = out
		cmd.Dir = "/"
		cmd.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
		err = cmd.Run()
		cancel()
		if err != nil {
			return fmt.Errorf("%s failed: %w", step, err)
		}
		fmt.Fprintf(out, "### %s done\n", step)
	}
	return nil
}

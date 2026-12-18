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
	"strconv"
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
var setupOrder = []string{"wsl-mirrored", "updates", "swap", "print", "docker", "caddy", "caddy-local", "meilisearch", "meilisearch-local", "postgres-local"}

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
	checks := []SetupCheck{checkUpdates(), checkSwap(), checkPrint(ctx), checkDocker(ctx), checkCaddy(ctx), checkMeili(ctx), checkLocal(ctx, "caddy-local", "deployer-caddy"), checkLocal(ctx, "meilisearch-local", "deployer-meili"), checkPostgresLocal(ctx)}
	if isWSL() {
		checks = append(checks, checkMirrored(ctx))
	}
	return checks
}

// checkMirrored: inside WSL, whether WSL runs with mirrored networking, so that containers on the host's network
// reach what Windows itself serves on localhost (Postgres for a client moved from pm2 for Windows).
func checkMirrored(ctx context.Context) SetupCheck {
	if wslNetworkingMode(ctx) == "mirrored" {
		// From 0.28.0 the step also sets hostAddressLoopback, so a browser on this machine opens local network
		// access at the machine's own address. WSL doesn't report it, so .wslconfig says, and whether WSL started
		// after it was saved. Both details start with "Mirrored": the dashboard counts that as mirrored for moving
		// pm2 for Windows apps (only the loopback is missing).
		env, err := winEcho(ctx, "USERPROFILE")
		if err != nil || env["USERPROFILE"] == "" {
			return check("wsl-mirrored", "done", "")
		}
		cfg := linuxPath(env["USERPROFILE"]) + "/.wslconfig"
		b, err := os.ReadFile(cfg)
		if err != nil || !reLoopbackSet.Match(b) {
			return check("wsl-mirrored", "missing", "Mirrored, but a browser on this machine can't open what WSL serves at the machine's own network address (local network access) until hostAddressLoopback is set in .wslconfig.")
		}
		if st, err := os.Stat(cfg); err == nil && st.ModTime().After(wslStartedAt()) {
			return check("wsl-mirrored", "missing", "Mirrored; hostAddressLoopback is set in .wslconfig and applies once WSL restarts.")
		}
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
var reLoopbackSet = regexp.MustCompile(`(?im)^[ \t]*hostAddressLoopback[ \t]*=[ \t]*true\b`)

// wslStartedAt is when WSL's virtual machine started (its kernel's uptime), which is when it last read .wslconfig.
func wslStartedAt() time.Time {
	f := strings.Fields(readFirstLine("/proc/uptime"))
	if len(f) == 0 {
		return time.Now()
	}
	up, err := strconv.ParseFloat(f[0], 64)
	if err != nil {
		return time.Now()
	}
	return time.Now().Add(-time.Duration(up * float64(time.Second)))
}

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
	case "deployer true", "deployer false":
		return check(step, "blocked", "This machine runs the cloud-server version.")
	}
	return check(step, "missing", "")
}

// checkPostgresLocal: a PostgreSQL of this machine's own (Ubuntu's package), for apps that keep their database here
// (from 0.31.0). Not needed by VEC clients moved from pm2, which keep the Postgres they had.
func checkPostgresLocal(ctx context.Context) SetupCheck {
	out, err := run(ctx, 10*time.Second, "pg_lsclusters", "--no-header")
	if err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			f := strings.Fields(l)
			if len(f) >= 4 && f[3] == "online" {
				return check("postgres-local", "done", fmt.Sprintf("PostgreSQL %s on port %s.", f[0], f[2]))
			}
		}
		return check("postgres-local", "missing", "Installed but stopped.")
	}
	if canConnect("127.0.0.1", 5432) {
		return check("postgres-local", "blocked", "Another Postgres (Windows' own, say) already answers on port 5432.")
	}
	return check("postgres-local", "missing", "Only needed for apps that keep their database on this machine, such as the License Plate Reader.")
}

func checkMeili(ctx context.Context) SetupCheck {
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{.State.Running}}", "deployer-meili")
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
	if _, err := os.Stat("/etc/needrestart/conf.d/90-deployer.conf"); err != nil {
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
	if _, err := run(ctx, 10*time.Second, "docker", "network", "inspect", "deployer"); err != nil {
		missing = append(missing, "the deployer network")
	}
	if _, err := os.Stat("/opt/deployer/deployments"); err != nil {
		missing = append(missing, "/opt/deployer")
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
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{.State.Running}}", "deployer-caddy")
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

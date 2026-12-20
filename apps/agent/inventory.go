//go:build linux

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Everything here only reads.

func run(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	// Without this, Output waits for every process holding the pipe, not just the one started: a command that starts
	// a daemon (as `pm2 jlist` once did) keeps stdout open forever, and the agent hung there.
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.Output()
	if ee, ok := err.(*exec.ExitError); ok && len(ee.Stderr) > 0 {
		return out, fmt.Errorf("%s: %s", err, strings.TrimSpace(string(ee.Stderr)))
	}
	return out, err
}

// ---- listening ports: pid -> ports, from `ss -ltnpH`

var ssPid = regexp.MustCompile(`pid=(\d+)`)

func listeningPorts(ctx context.Context) map[int][]int {
	out, err := run(ctx, 5*time.Second, "ss", "-ltnpH")
	ports := map[int][]int{}
	if err != nil {
		return ports
	}
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Fields(line)
		if len(f) < 6 {
			continue
		}
		local := f[3] // 0.0.0.0:3001, [::]:3001, *:3001
		i := strings.LastIndex(local, ":")
		port, err := strconv.Atoi(local[i+1:])
		if err != nil {
			continue
		}
		for _, m := range ssPid.FindAllStringSubmatch(line, -1) {
			pid, _ := strconv.Atoi(m[1])
			if !containsInt(ports[pid], port) {
				ports[pid] = append(ports[pid], port)
			}
		}
	}
	return ports
}

func containsInt(xs []int, x int) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// ---- nginx

// NginxSite is one `server { }` block of an enabled nginx site.
type NginxSite struct {
	File        string
	ServerNames []string
	Listen      []string
	SSL         bool
	Root        *string
	ProxyPass   *string
}

var nginxComment = regexp.MustCompile(`(?m)#.*$`)

// collectNginx reads enabled sites and conf.d, for local network access taking over a port nginx serves (lan.go). The
// inventory no longer lists them (0.39.0). It's a small parser for the shapes certbot and hand-written sites
// use (server blocks with server_name/listen/root/location/proxy_pass), not a full nginx config parser.
func collectNginx() ([]NginxSite, *string) {
	sites := []NginxSite{}
	files, _ := filepath.Glob("/etc/nginx/sites-enabled/*")
	conf, _ := filepath.Glob("/etc/nginx/conf.d/*.conf")
	files = append(files, conf...)
	if len(files) == 0 {
		if _, err := os.Stat("/etc/nginx"); err != nil {
			msg := "nginx is not installed"
			return sites, &msg
		}
	}
	for _, f := range files {
		b, err := os.ReadFile(f) // follows the sites-available symlink
		if err != nil {
			continue
		}
		for _, block := range serverBlocks(nginxComment.ReplaceAllString(string(b), "")) {
			sites = append(sites, parseServerBlock(f, block))
		}
	}
	return sites, nil
}

// serverBlocks returns the body of each top-level `server { ... }`.
func serverBlocks(src string) []string {
	var out []string
	re := regexp.MustCompile(`(?m)(^|[;{}\s])server\s*\{`)
	for _, loc := range re.FindAllStringIndex(src, -1) {
		start := loc[1]
		depth := 1
		for i := start; i < len(src); i++ {
			switch src[i] {
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 {
					out = append(out, src[start:i])
					i = len(src)
				}
			}
		}
	}
	return out
}

var directive = regexp.MustCompile(`(?m)^\s*(server_name|listen|root|proxy_pass|ssl_certificate)\s+([^;]+);`)
var locationRoot = regexp.MustCompile(`location\s+/\s*\{([^}]*)\}`)

func parseServerBlock(file, body string) NginxSite {
	site := NginxSite{File: file, ServerNames: []string{}, Listen: []string{}}
	// Directives from `location / { }` win for root/proxy_pass, since that's what serves the site.
	var locRoot, locProxy string
	if m := locationRoot.FindStringSubmatch(body); m != nil {
		for _, d := range directive.FindAllStringSubmatch(m[1], -1) {
			switch d[1] {
			case "proxy_pass":
				locProxy = strings.TrimSpace(d[2])
			case "root":
				locRoot = strings.TrimSpace(d[2])
			}
		}
	}
	var root, proxy string
	for _, d := range directive.FindAllStringSubmatch(body, -1) {
		v := strings.TrimSpace(d[2])
		switch d[1] {
		case "server_name":
			site.ServerNames = append(site.ServerNames, strings.Fields(v)...)
		case "listen":
			site.Listen = append(site.Listen, v)
			if strings.Contains(v, "ssl") || strings.HasPrefix(v, "443") {
				site.SSL = true
			}
		case "ssl_certificate":
			site.SSL = true
		case "root":
			if root == "" {
				root = v
			}
		case "proxy_pass":
			if proxy == "" {
				proxy = v
			}
		}
	}
	if locProxy != "" {
		proxy = locProxy
	}
	if locRoot != "" {
		root = locRoot
	}
	site.Root, site.ProxyPass = strPtr(root), strPtr(proxy)
	return site
}

// ---- docker

func collectDocker(ctx context.Context) DockerInfo {
	out, err := run(ctx, 5*time.Second, "docker", "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return DockerInfo{}
	}
	return DockerInfo{Available: true, Version: strPtr(strings.TrimSpace(string(out)))}
}

func collectInventory(ctx context.Context) Inventory {
	return Inventory{
		Type:        "inventory",
		CollectedAt: time.Now().UTC().Format(time.RFC3339),
		// pm2, nginx and Meilisearch aren't looked at from 0.39.0; sent empty for dashboards that still read them.
		Pm2:          []struct{}{},
		Nginx:        []struct{}{},
		Docker:       collectDocker(ctx),
		Setup:        collectSetup(ctx),
		Deployments:  collectDeployments(ctx),
		Tunnel:       collectTunnel(ctx),
		Cloudflared:  collectCloudflared(ctx),
		Databases:    collectDatabases(ctx),
		PgDump:       anyPgDumpVersion(ctx),
		Usage:        collectUsage(ctx),
		LanAddresses: lanAddresses(),
		LocalName:    collectLocalName(ctx),
	}
}

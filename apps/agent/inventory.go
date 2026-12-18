//go:build linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Everything here only reads. The agent never starts, stops or edits pm2 processes or nginx sites.

func run(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	// Without this, Output waits for every process holding the pipe, not just the one started: `pm2 jlist` run just
	// as a pm2 daemon dies starts a new daemon that keeps stdout open forever, and the agent hung there.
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

// childrenByPid maps each pid to its direct children, from /proc/<pid>/stat.
func childrenByPid() map[int][]int {
	kids := map[int][]int{}
	dirs, _ := filepath.Glob("/proc/[0-9]*/stat")
	for _, f := range dirs {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		// "pid (comm) state ppid ..."; comm may contain spaces or parentheses, so split after the last ')'.
		s := string(b)
		i := strings.LastIndex(s, ")")
		if i < 0 {
			continue
		}
		fields := strings.Fields(s[i+1:])
		if len(fields) < 2 {
			continue
		}
		pid, err1 := strconv.Atoi(strings.Fields(s)[0])
		ppid, err2 := strconv.Atoi(fields[1])
		if err1 == nil && err2 == nil {
			kids[ppid] = append(kids[ppid], pid)
		}
	}
	return kids
}

// descendants returns pid and every process under it. pm2 apps started through `npm start` have pm2's pid on
// npm, while the node process that listens on the port and holds the memory is a child of it.
func descendants(pid int, kids map[int][]int) []int {
	out := []int{pid}
	for i := 0; i < len(out) && len(out) < 256; i++ {
		out = append(out, kids[out[i]]...)
	}
	return out
}

// rssBytes reads a process's resident memory from /proc/<pid>/statm.
func rssBytes(pid int) uint64 {
	f := strings.Fields(readFirstLine(fmt.Sprintf("/proc/%d/statm", pid)))
	if len(f) < 2 {
		return 0
	}
	pages, err := strconv.ParseUint(f[1], 10, 64)
	if err != nil {
		return 0
	}
	return pages * uint64(os.Getpagesize())
}

func containsInt(xs []int, x int) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// ---- pm2

type pm2Entry struct {
	Name  string `json:"name"`
	PmID  int    `json:"pm_id"`
	PID   int    `json:"pid"`
	Monit struct {
		Memory uint64  `json:"memory"`
		CPU    float64 `json:"cpu"`
	} `json:"monit"`
	Env struct {
		Status      string `json:"status"`
		Cwd         string `json:"pm_cwd"`
		ExecPath    string `json:"pm_exec_path"`
		Restarts    int    `json:"restart_time"`
		Uptime      int64  `json:"pm_uptime"` // ms since epoch when started
		NodeVersion string `json:"node_version"`
		Username    string `json:"username"`
		ErrLog      string `json:"pm_err_log_path"`
		OutLog      string `json:"pm_out_log_path"`
	} `json:"pm2_env"`
}

// pm2Users finds every user with a running pm2 daemon, since pm2 keeps one per user (often root and a deploy
// user). Only users whose daemon is alive are returned: `pm2 jlist` would otherwise start a new daemon.
func pm2Users() []string {
	homes := []string{"/root/.pm2"}
	more, _ := filepath.Glob("/home/*/.pm2")
	homes = append(homes, more...)
	var users []string
	for _, h := range homes {
		pid, err := strconv.Atoi(readFirstLine(filepath.Join(h, "pm2.pid")))
		if err != nil || syscall.Kill(pid, 0) != nil {
			continue
		}
		if h == "/root/.pm2" {
			users = append(users, "root")
		} else {
			users = append(users, filepath.Base(filepath.Dir(h)))
		}
	}
	return users
}

var reSafeDir = regexp.MustCompile(`^/[A-Za-z0-9_./+-]+$`)

// pm2Shell is the shell command that runs `pm2 <args>` as user, for su's login shell. pm2 installed through nvm is
// often only on PATH in interactive terminals (Ubuntu's .bashrc stops early otherwise), so the folder of the Node the
// user's running pm2 daemon uses goes first on PATH when pm2 is there: that's where nvm puts it, and it matches the
// daemon's version.
func pm2Shell(user, args string) string {
	home := "/root/.pm2"
	if user != "root" {
		home = filepath.Join("/home", user, ".pm2")
	}
	if pid, err := strconv.Atoi(readFirstLine(filepath.Join(home, "pm2.pid"))); err == nil {
		if exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err == nil {
			dir := filepath.Dir(exe)
			if _, err := os.Stat(filepath.Join(dir, "pm2")); err == nil && reSafeDir.MatchString(dir) {
				return fmt.Sprintf(`PATH='%s':"$PATH" pm2 %s`, dir, args)
			}
		}
	}
	return "pm2 " + args
}

// collectPm2 lists every pm2 app: Linux's, and on WSL also those of pm2 for Windows (marked Windows, only read).
func collectPm2(ctx context.Context) ([]Pm2Process, *string) {
	procs, err := collectLinuxPm2(ctx)
	win, winErr := collectWindowsPm2(ctx)
	procs = append(procs, win...)
	switch {
	case len(win) > 0 && len(procs) == len(win):
		err = winErr // Linux has no pm2 here; that's expected when the apps run on Windows
	case winErr != nil && err != nil:
		msg := *err + "; " + *winErr
		err = &msg
	case winErr != nil:
		err = winErr
	}
	return procs, err
}

func collectLinuxPm2(ctx context.Context) ([]Pm2Process, *string) {
	users := pm2Users()
	procs := []Pm2Process{}
	if len(users) == 0 {
		msg := "no running pm2 daemon found (/root/.pm2 or /home/*/.pm2)"
		return procs, &msg
	}
	ports := listeningPorts(ctx)
	kids := childrenByPid()
	var errs []string
	for _, user := range users {
		out, err := run(ctx, 20*time.Second, "su", "-", user, "-c", pm2Shell(user, "jlist"))
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", user, err))
			continue
		}
		// pm2 can print warnings before the JSON.
		raw := string(out)
		if i := strings.Index(raw, "["); i > 0 {
			raw = raw[i:]
		}
		var entries []pm2Entry
		if err := json.Unmarshal([]byte(raw), &entries); err != nil {
			errs = append(errs, fmt.Sprintf("%s: unreadable pm2 jlist output", user))
			continue
		}
		for _, e := range entries {
			u := user
			p := Pm2Process{
				Name:        e.Name,
				PmID:        e.PmID,
				Status:      e.Env.Status,
				Cwd:         strPtr(e.Env.Cwd),
				Script:      strPtr(e.Env.ExecPath),
				NodeVersion: strPtr(e.Env.NodeVersion),
				Restarts:    e.Env.Restarts,
				MemoryBytes: e.Monit.Memory,
				CPUPercent:  e.Monit.CPU,
				User:        &u,
				errLog:      e.Env.ErrLog,
				outLog:      e.Env.OutLog,
			}
			if e.Env.Status == "online" && e.Env.Uptime > 0 {
				up := time.Since(time.UnixMilli(e.Env.Uptime)).Seconds()
				p.UptimeSeconds = &up
			}
			if e.PID > 0 {
				tree := descendants(e.PID, kids)
				for _, pid := range tree {
					if ps := ports[pid]; len(ps) > 0 {
						port := ps[0]
						p.Port = &port
						break
					}
				}
				// pm2 only measures its own child (npm); count the whole tree so the figure is the app's real usage.
				if len(tree) > 1 {
					var total uint64
					for _, pid := range tree {
						total += rssBytes(pid)
					}
					if total > p.MemoryBytes {
						p.MemoryBytes = total
					}
				}
			}
			procs = append(procs, p)
		}
	}
	if len(errs) > 0 {
		msg := strings.Join(errs, "; ")
		return procs, &msg
	}
	return procs, nil
}

// ---- nginx

var nginxComment = regexp.MustCompile(`(?m)#.*$`)

// collectNginx reads enabled sites and conf.d. It's a small parser for the shapes certbot and hand-written sites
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

// ---- docker and meilisearch

func collectDocker(ctx context.Context) DockerInfo {
	out, err := run(ctx, 5*time.Second, "docker", "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return DockerInfo{}
	}
	return DockerInfo{Available: true, Version: strPtr(strings.TrimSpace(string(out)))}
}

func collectMeili(ctx context.Context) MeiliInfo {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:7700/health", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return MeiliInfo{}
	}
	res.Body.Close()
	return MeiliInfo{Running: res.StatusCode == http.StatusOK}
}

func collectInventory(ctx context.Context) Inventory {
	pm2, pm2Err := collectPm2(ctx)
	nginx, nginxErr := collectNginx()
	return Inventory{
		Type:         "inventory",
		CollectedAt:  time.Now().UTC().Format(time.RFC3339),
		Pm2:          pm2,
		Pm2Error:     pm2Err,
		Nginx:        nginx,
		NginxError:   nginxErr,
		Docker:       collectDocker(ctx),
		Meilisearch:  collectMeili(ctx),
		Setup:        collectSetup(ctx),
		Deployments:  collectDeployments(ctx),
		Tunnel:       collectTunnel(ctx),
		Cloudflared:  collectCloudflared(ctx),
		Databases:    collectDatabases(ctx, pm2),
		PgDump:       anyPgDumpVersion(ctx, pm2),
		Usage:        collectUsage(ctx, pm2),
		LanAddresses: lanAddresses(),
		LocalName:    collectLocalName(ctx),
	}
}

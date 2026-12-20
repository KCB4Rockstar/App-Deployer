//go:build linux

package main

// What each client takes on the machine (from 0.17.0), for the server's and the client's pages and the capacity
// checks before a new client: the memory of its running containers, and the disk its own files take (the dashboard's
// clients: /opt/deployer/deployments/<code> and /opt/deployer/frontends/<code>). Only reads. pm2 apps' folders were
// measured too until 0.39.0; `pm2` is now always empty.
//
// Folder sizes change slowly and du can take a while on a big folder, so they're measured at most once an hour.

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// UsageReport goes with the inventory. Folder sizes are keyed by deployment codename.
type UsageReport struct {
	MeasuredAt string            `json:"measuredAt"`
	Clients    map[string]uint64 `json:"clients"`
	Pm2        map[string]uint64 `json:"pm2"`
}

var usageCache struct {
	sync.Mutex
	at     time.Time
	report *UsageReport
}

func collectUsage(ctx context.Context) *UsageReport {
	usageCache.Lock()
	defer usageCache.Unlock()
	if usageCache.report != nil && time.Since(usageCache.at) < time.Hour {
		return usageCache.report
	}
	r := &UsageReport{MeasuredAt: time.Now().UTC().Format(time.RFC3339), Clients: map[string]uint64{}, Pm2: map[string]uint64{}}
	for _, root := range []string{deploymentsDir, frontendsDir} {
		entries, _ := os.ReadDir(root)
		for _, e := range entries {
			if e.IsDir() && reCode.MatchString(e.Name()) {
				if n, ok := dirSize(ctx, filepath.Join(root, e.Name())); ok {
					r.Clients[e.Name()] += n
				}
			}
		}
	}
	usageCache.at = time.Now()
	usageCache.report = r
	return r
}

// dirSize: bytes used by a folder and everything in it (du -sb), false when it isn't there.
func dirSize(ctx context.Context, path string) (uint64, bool) {
	if st, err := os.Stat(path); err != nil || !st.IsDir() {
		return 0, false
	}
	out, err := run(ctx, 2*time.Minute, "du", "-sb", path)
	if err != nil && len(out) == 0 {
		return 0, false
	}
	f := strings.Fields(string(out))
	if len(f) == 0 {
		return 0, false
	}
	n, err := strconv.ParseUint(f[0], 10, 64)
	return n, err == nil
}

// containerMemory: each running container's memory use, by name (docker stats, one sample).
func containerMemory(ctx context.Context) map[string]uint64 {
	out, err := run(ctx, 30*time.Second, "docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}")
	mem := map[string]uint64{}
	if err != nil {
		return mem
	}
	sc := bufio.NewScanner(strings.NewReader(string(out)))
	for sc.Scan() {
		name, usage, ok := strings.Cut(sc.Text(), "\t")
		if !ok {
			continue
		}
		used, _, _ := strings.Cut(usage, "/")
		if n, ok := parseDockerSize(strings.TrimSpace(used)); ok {
			mem[name] = n
		}
	}
	return mem
}

var reDockerSize = regexp.MustCompile(`^([0-9.]+)\s*([KMGT]?i?B)$`)

// parseDockerSize reads docker's sizes: "123.4MiB", "1.2GiB", "512kB", "0B".
func parseDockerSize(s string) (uint64, bool) {
	m := reDockerSize.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	v, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	mult := map[string]float64{
		"B": 1, "kB": 1e3, "KB": 1e3, "MB": 1e6, "GB": 1e9, "TB": 1e12,
		"KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30, "TiB": 1 << 40,
	}[m[2]]
	if mult == 0 {
		return 0, false
	}
	return uint64(v * mult), true
}

//go:build linux

package main

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func readFirstLine(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0])
}

func osPrettyName() string {
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return runtime.GOOS
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		if v, ok := strings.CutPrefix(s.Text(), "PRETTY_NAME="); ok {
			return strings.Trim(v, `"`)
		}
	}
	return runtime.GOOS
}

// meminfo returns MemTotal and MemAvailable in bytes.
func meminfo() (total, available uint64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) < 2 {
			continue
		}
		kb, _ := strconv.ParseUint(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			total = kb * 1024
		case "MemAvailable:":
			available = kb * 1024
		}
	}
	return total, available
}

// publicIP asks the cloud metadata service. DigitalOcean first; other providers return nil and the IP typed at
// registration is kept.
func publicIP(ctx context.Context) *string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet,
		"http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil
	}
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64))
	return strPtr(strings.TrimSpace(string(b)))
}

func collectFacts(ctx context.Context) HostFacts {
	host, _ := os.Hostname()
	total, _ := meminfo()
	return HostFacts{
		Hostname:      host,
		OS:            osPrettyName(),
		Kernel:        readFirstLine("/proc/sys/kernel/osrelease"),
		Arch:          runtime.GOARCH,
		CPUs:          runtime.NumCPU(),
		MemTotalBytes: total,
		PublicIP:      publicIP(ctx),
		WSL:           isWSL(),
	}
}

// realMounts lists block-device filesystems: the root disk plus attached volumes, not tmpfs/overlay/snap loops.
func realMounts() []string {
	f, err := os.Open("/proc/mounts")
	if err != nil {
		return []string{"/"}
	}
	defer f.Close()
	seen := map[string]bool{}
	var out []string
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) < 3 {
			continue
		}
		dev, mount, fstype := fields[0], fields[1], fields[2]
		// Read-only disks can't fill up: WSL attaches its kernel headers as a small one that is always 100% used.
		if len(fields) > 3 && strings.HasPrefix(fields[3]+",", "ro,") {
			continue
		}
		if !strings.HasPrefix(dev, "/dev/") || strings.HasPrefix(dev, "/dev/loop") {
			continue
		}
		if fstype != "ext4" && fstype != "xfs" && fstype != "btrfs" {
			continue
		}
		if strings.HasPrefix(mount, "/boot") || seen[dev] {
			continue
		}
		seen[dev] = true
		out = append(out, mount)
	}
	if len(out) == 0 {
		out = []string{"/"}
	}
	return out
}

func collectHeartbeat() Heartbeat {
	hb := Heartbeat{Type: "heartbeat", Disks: []DiskUsage{}}
	if f := strings.Fields(readFirstLine("/proc/uptime")); len(f) > 0 {
		hb.UptimeSeconds, _ = strconv.ParseFloat(f[0], 64)
	}
	if f := strings.Fields(readFirstLine("/proc/loadavg")); len(f) > 0 {
		hb.Load1, _ = strconv.ParseFloat(f[0], 64)
	}
	total, avail := meminfo()
	hb.MemUsedBytes = total - avail
	for _, m := range realMounts() {
		var st syscall.Statfs_t
		if syscall.Statfs(m, &st) != nil {
			continue
		}
		size := st.Blocks * uint64(st.Bsize)
		free := st.Bavail * uint64(st.Bsize)
		hb.Disks = append(hb.Disks, DiskUsage{Mount: m, TotalBytes: size, UsedBytes: size - free})
	}
	return hb
}

// isWSL: the agent runs inside WSL on a Windows machine (a local server installed with install.ps1).
func isWSL() bool {
	if _, err := os.Stat("/proc/sys/fs/binfmt_misc/WSLInterop"); err == nil {
		return true
	}
	return strings.Contains(strings.ToLower(readFirstLine("/proc/sys/kernel/osrelease")), "microsoft")
}

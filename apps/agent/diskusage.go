//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// readDiskUsage (agents from 0.41.0): how full the machine's disks are and what takes the space, for the server
// page's Disk card. Only reads. Always answers `filesystems` (each real disk's size, used and free) and Docker's own
// figures (`docker`: images, containers, volumes and build cache, with what could be reclaimed). Given a filesystem's
// mount point in `path`, it also walks that filesystem (never crossing into another one) and answers `scan`: its
// folder tree with sizes, the biggest files, and how long it took. Only names, sizes and dates leave the machine.
type diskUsageSpec struct {
	Path string `json:"path"`
}

type duFilesystem struct {
	Mount  string `json:"mount"`
	Device string `json:"device"`
	Type   string `json:"type"`
	Size   int64  `json:"size"`
	Used   int64  `json:"used"`
	Free   int64  `json:"free"`
	Inodes int64  `json:"inodes"`
	// Inodes in use: a disk can be "full" with space left when millions of tiny files use them all.
	InodesUsed int64 `json:"inodesUsed"`
}

type duScanResult struct {
	Path      string   `json:"path"`
	Tree      *duNode  `json:"tree"`
	Biggest   []duFile `json:"biggest"`
	Ms        int64    `json:"ms"`
	Unread    int      `json:"unread"`
	Mounts    []string `json:"mounts"`
	Stopped   bool     `json:"stopped"`
	ScannedAt string   `json:"scannedAt"`
}

// Disk filesystems worth showing; the rest (tmpfs, overlay, squashfs snaps, proc and the like) aren't disks.
var diskFsTypes = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true, "vfat": true, "exfat": true,
	"ntfs": true, "ntfs3": true, "fuseblk": true, "f2fs": true, "jfs": true, "reiserfs": true, "9p": true, "drvfs": true,
}

// A scan is at most this long; past it, the answer is what was read so far, marked as stopped.
const diskScanLimit = 4 * time.Minute

var diskScanBusy sync.Mutex

func readFilesystems() ([]duFilesystem, error) {
	raw, err := os.ReadFile("/proc/self/mounts")
	if err != nil {
		return nil, err
	}
	var out []duFilesystem
	seen := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) < 3 || !diskFsTypes[f[2]] {
			continue
		}
		dev, mount := unescapeMount(f[0]), unescapeMount(f[1])
		// Bind mounts and Docker's own mounts show the same disk again.
		if seen[dev] || strings.HasPrefix(mount, "/var/lib/docker/") || strings.HasPrefix(mount, "/snap/") {
			continue
		}
		var st syscall.Statfs_t
		if syscall.Statfs(mount, &st) != nil || st.Blocks == 0 {
			continue
		}
		seen[dev] = true
		bs := int64(st.Bsize)
		out = append(out, duFilesystem{
			Mount: mount, Device: dev, Type: f[2],
			Size: int64(st.Blocks) * bs, Used: int64(st.Blocks-st.Bfree) * bs, Free: int64(st.Bavail) * bs,
			Inodes: int64(st.Files), InodesUsed: int64(st.Files - st.Ffree),
		})
	}
	return out, nil
}

// /proc/self/mounts writes spaces and a few other characters as octal escapes (\040).
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

type duScanner struct {
	ctx     context.Context
	dev     uint64
	links   map[[2]uint64]bool
	biggest biggestFiles
	unread  int
	mounts  []string
	stopped bool
}

func (s *duScanner) dir(path, name string) *duNode {
	n := &duNode{Name: name}
	if s.ctx.Err() != nil {
		s.stopped = true
		return n
	}
	f, err := os.Open(path)
	if err != nil {
		s.unread++
		return n
	}
	ents, err := f.ReadDir(-1)
	f.Close()
	if err != nil {
		s.unread++
	}
	for _, e := range ents {
		p := filepath.Join(path, e.Name())
		var st syscall.Stat_t
		if syscall.Lstat(p, &st) != nil {
			s.unread++
			continue
		}
		size := int64(st.Blocks) * 512
		if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			if uint64(st.Dev) != s.dev {
				s.mounts = append(s.mounts, p)
				continue
			}
			k := s.dir(p, e.Name())
			k.Size += size
			k.Here += size
			n.Size += k.Size
			n.Files += k.Files
			n.Kids = append(n.Kids, k)
			continue
		}
		// A file with several names counts once, as du does.
		if st.Nlink > 1 {
			key := [2]uint64{uint64(st.Dev), uint64(st.Ino)}
			if s.links[key] {
				continue
			}
			s.links[key] = true
		}
		n.Size += size
		n.Here += size
		n.Files++
		if st.Mode&syscall.S_IFMT == syscall.S_IFREG {
			s.biggest.offer(duFile{Path: p, Size: size, Modified: int64(st.Mtim.Sec)})
		}
	}
	keepBig(n, duKeepKids, duKeepMin)
	return n
}

func scanFilesystem(ctx context.Context, root string) (*duScanResult, error) {
	var st syscall.Stat_t
	if err := syscall.Lstat(root, &st); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, diskScanLimit)
	defer cancel()
	start := time.Now()
	s := &duScanner{ctx: ctx, dev: uint64(st.Dev), links: map[[2]uint64]bool{}, biggest: biggestFiles{max: 40}}
	tree := s.dir(root, root)
	tree.Size += int64(st.Blocks) * 512
	tree.Here += int64(st.Blocks) * 512
	pruneTree(tree, duMaxNodes)
	if len(s.mounts) > 50 {
		s.mounts = s.mounts[:50]
	}
	return &duScanResult{
		Path: root, Tree: tree, Biggest: s.biggest.sorted(), Ms: time.Since(start).Milliseconds(), Unread: s.unread,
		Mounts: s.mounts, Stopped: s.stopped, ScannedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

// dockerDiskUsage is `docker system df`: one JSON object per kind (Images, Containers, Local Volumes, Build Cache),
// with Docker's own size strings.
func dockerDiskUsage(ctx context.Context) (string, error) {
	if _, err := exec.LookPath("docker"); err != nil {
		return "", errors.New("Docker isn't installed")
	}
	out, err := run(ctx, 60*time.Second, "docker", "system", "df", "--format", "{{json .}}")
	if err != nil {
		return "", err
	}
	var rows []json.RawMessage
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if l = strings.TrimSpace(l); l != "" && json.Valid([]byte(l)) {
			rows = append(rows, json.RawMessage(l))
		}
	}
	b, err := json.Marshal(rows)
	return string(b), err
}

func readDiskUsage(ctx context.Context, s diskUsageSpec) (map[string]string, error) {
	fss, err := readFilesystems()
	if err != nil {
		return nil, err
	}
	b, _ := json.Marshal(fss)
	data := map[string]string{"filesystems": string(b)}
	if d, err := dockerDiskUsage(ctx); err == nil {
		data["docker"] = d
	} else {
		data["dockerError"] = err.Error()
	}
	if s.Path == "" {
		return data, nil
	}
	ok := false
	for _, f := range fss {
		ok = ok || f.Mount == s.Path
	}
	if !ok {
		return nil, errors.New("not one of the machine's disks: " + s.Path)
	}
	if !diskScanBusy.TryLock() {
		return nil, errors.New("a disk scan is already running on this machine")
	}
	defer diskScanBusy.Unlock()
	scan, err := scanFilesystem(ctx, s.Path)
	if err != nil {
		return nil, err
	}
	b, err = json.Marshal(scan)
	if err != nil {
		return nil, err
	}
	data["scan"] = string(b)
	return data, nil
}

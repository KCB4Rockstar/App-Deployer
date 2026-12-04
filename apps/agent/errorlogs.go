//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// readErrorLogs: what the client backends wrote to their error output since the dashboard last asked. For a pm2 app
// that's its error log file (pm2's own path for it); for a container the agent started, its stderr from `docker logs`.
// Only reads; each source gives at most logChunkMax bytes per call, and the first read of a source only goes back
// logFirstRead bytes (or a day, for a container), so a huge old log isn't sent.

const (
	logChunkMax  = 256 << 10
	logFirstRead = 64 << 10
	maxLogSource = 100
)

type logSourceSpec struct {
	Kind   string `json:"kind"` // pm2 | container
	Name   string `json:"name"`
	Cursor string `json:"cursor"` // what this call returned last time; empty the first time
}

type readLogsSpec struct {
	Sources []logSourceSpec `json:"sources"`
}

type logChunk struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Cursor string `json:"cursor"`
	Text   string `json:"text"`
	// Skipped is true when more was written than one call returns, so some lines in between weren't read.
	Skipped bool   `json:"skipped"`
	Error   string `json:"error,omitempty"`
}

func readErrorLogs(ctx context.Context, s readLogsSpec) (map[string]string, error) {
	if len(s.Sources) > maxLogSource {
		return nil, fmt.Errorf("at most %d log sources at a time", maxLogSource)
	}
	var pm2 map[string]Pm2Process
	var containers map[string]bool
	out := make([]logChunk, 0, len(s.Sources))
	for _, src := range s.Sources {
		c := logChunk{Kind: src.Kind, Name: src.Name, Cursor: src.Cursor}
		var err error
		switch src.Kind {
		case "pm2":
			if pm2 == nil {
				pm2 = map[string]Pm2Process{}
				procs, _ := collectPm2(ctx)
				for _, p := range procs {
					pm2[p.Name] = p
				}
			}
			p, ok := pm2[src.Name]
			switch {
			case !ok:
				err = errors.New("no such pm2 app")
			case p.errLog == "" || p.errLog == "/dev/null":
				err = errors.New("pm2 keeps no error log for this app")
			default:
				err = readLogFile(p.errLog, &c)
			}
		case "container":
			if containers == nil {
				containers = map[string]bool{}
				cs, _ := managedContainers(ctx, "", "")
				for _, x := range cs {
					containers[x.Name] = true
				}
			}
			if !containers[src.Name] {
				err = errors.New("not a container the agent started")
			} else {
				err = readContainerStderr(ctx, src.Name, &c)
			}
		default:
			err = fmt.Errorf("unknown log source %q", src.Kind)
		}
		if err != nil {
			c.Error = err.Error()
		}
		out = append(out, c)
	}
	raw, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	return map[string]string{"logs": string(raw)}, nil
}

// readLogFile reads a log file from the cursor "<inode>:<offset>". A different inode or a shorter file means the log
// was rotated or flushed, so it starts again from the top of the new file.
func readLogFile(path string, c *logChunk) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("the error log isn't a plain file")
	}
	st, _ := info.Sys().(*syscall.Stat_t)
	var inode uint64
	if st != nil {
		inode = st.Ino
	}
	size := info.Size()
	start := int64(-1)
	if ino, off, ok := strings.Cut(c.Cursor, ":"); ok {
		i, e1 := strconv.ParseUint(ino, 10, 64)
		o, e2 := strconv.ParseInt(off, 10, 64)
		if e1 == nil && e2 == nil && i == inode && o <= size {
			start = o
		} else if e1 == nil && e2 == nil {
			start = 0 // rotated or flushed
		}
	}
	if start < 0 {
		start = max(0, size-logFirstRead)
	}
	if size-start > logChunkMax {
		start = size - logChunkMax
		c.Skipped = true
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	buf := make([]byte, size-start)
	n, err := f.ReadAt(buf, start)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	buf = buf[:n]
	// Only whole lines; a line still being written is taken next time.
	if i := bytes.LastIndexByte(buf, '\n'); i >= 0 {
		buf = buf[:i+1]
	} else {
		buf = buf[:0]
	}
	c.Text = string(buf)
	c.Cursor = fmt.Sprintf("%d:%d", inode, start+int64(len(buf)))
	return nil
}

// readContainerStderr reads a container's stderr after the cursor (the timestamp of the last line taken).
func readContainerStderr(ctx context.Context, name string, c *logChunk) error {
	since := "24h"
	var after time.Time
	if t, err := time.Parse(time.RFC3339Nano, c.Cursor); err == nil {
		after = t
		since = c.Cursor
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "logs", "--timestamps", "--since", since, name)
	cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	cmd.Stdout = io.Discard
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	var kept []string
	var size int
	sc := bufio.NewScanner(stderr)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		// Lines keep docker's timestamp in front, so the dashboard knows when each was written.
		line := sc.Text()
		ts, _, _ := strings.Cut(line, " ")
		t, err := time.Parse(time.RFC3339Nano, ts)
		if err != nil || !t.After(after) {
			continue
		}
		c.Cursor = ts
		kept = append(kept, line)
		size += len(line) + 1
		for size > logChunkMax && len(kept) > 0 {
			size -= len(kept[0]) + 1
			kept = kept[1:]
			c.Skipped = true
		}
	}
	if err := cmd.Wait(); err != nil && ctx.Err() != nil {
		return errors.New("docker logs took too long")
	}
	if len(kept) > 0 {
		c.Text = strings.Join(kept, "\n") + "\n"
	}
	return nil
}

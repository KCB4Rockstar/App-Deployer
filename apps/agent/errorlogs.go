//go:build linux

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

// readErrorLogs: what the client backends wrote to their error output since the dashboard last asked: for a container
// the agent started, its stderr from `docker logs` (pm2 apps' error log files were read until 0.39.0).
// Only reads; each source gives at most logChunkMax bytes per call, and the first read of a source only goes back a
// day, so a huge old log isn't sent.

const (
	logChunkMax  = 256 << 10
	maxLogSource = 100
)

type logSourceSpec struct {
	Kind   string `json:"kind"` // container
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
	var containers map[string]bool
	out := make([]logChunk, 0, len(s.Sources))
	for _, src := range s.Sources {
		c := logChunk{Kind: src.Kind, Name: src.Name, Cursor: src.Cursor}
		var err error
		switch src.Kind {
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

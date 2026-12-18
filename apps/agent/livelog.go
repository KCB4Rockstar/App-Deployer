//go:build linux

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// The live log window: everything a client's backend writes (output and errors), read a little at a time from where
// the last read stopped. For a pm2 app that's its two log files; for a container the agent started, `docker logs`.
// Only reads.

type liveLogSpec struct {
	Kind   string `json:"kind"` // pm2 | container
	Name   string `json:"name"`
	Cursor string `json:"cursor"` // what the last call returned; empty the first time
}

type liveLine struct {
	Stream string `json:"s"`            // out | err
	Time   string `json:"ts,omitempty"` // containers only: when docker took the line
	Text   string `json:"t"`
}

type liveLog struct {
	Cursor  string     `json:"cursor"`
	Lines   []liveLine `json:"lines"`
	Skipped bool       `json:"skipped"`
}

const liveFirstLines = "300"

var reContainerName = regexp.MustCompile(`^deployer-[a-z0-9-]{1,100}$`)

func readLiveLog(ctx context.Context, s liveLogSpec) (map[string]string, error) {
	if !rePm2Name.MatchString(s.Name) && !reContainerName.MatchString(s.Name) {
		return nil, errors.New("bad log source")
	}
	var l liveLog
	switch s.Kind {
	case "pm2":
		p, err := findPm2Any(ctx, s.Name)
		if err != nil {
			return nil, err
		}
		outCur, errCur, _ := strings.Cut(s.Cursor, "|")
		var cursors [2]string
		for i, f := range []struct{ stream, path, cursor string }{{"out", p.outLog, outCur}, {"err", p.errLog, errCur}} {
			if f.path == "" || f.path == "/dev/null" {
				continue
			}
			c := logChunk{Cursor: f.cursor}
			if err := readLogFile(f.path, &c); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return nil, err
			}
			cursors[i] = c.Cursor
			l.Skipped = l.Skipped || c.Skipped
			for _, line := range strings.Split(strings.TrimSuffix(c.Text, "\n"), "\n") {
				if line != "" {
					l.Lines = append(l.Lines, liveLine{Stream: f.stream, Text: line})
				}
			}
		}
		l.Cursor = cursors[0] + "|" + cursors[1]
	case "container":
		cs, err := managedContainers(ctx, "", "")
		if err != nil {
			return nil, err
		}
		found := false
		for _, c := range cs {
			found = found || c.Name == s.Name
		}
		if !found {
			return nil, errors.New("not a container the agent started")
		}
		if err := readContainerLog(ctx, s.Name, s.Cursor, &l); err != nil {
			return nil, err
		}
	default:
		return nil, fmt.Errorf("unknown log source %q", s.Kind)
	}
	if l.Lines == nil {
		l.Lines = []liveLine{}
	}
	raw, err := json.Marshal(l)
	if err != nil {
		return nil, err
	}
	return map[string]string{"log": string(raw)}, nil
}

// readContainerLog reads a container's output and errors after the cursor (the timestamp of the last line taken),
// or its last few hundred lines the first time, in the order docker took them.
func readContainerLog(ctx context.Context, name, cursor string, l *liveLog) error {
	args := []string{"logs", "--timestamps"}
	var after time.Time
	if t, err := time.Parse(time.RFC3339Nano, cursor); err == nil {
		after = t
		args = append(args, "--since", cursor)
	} else {
		args = append(args, "--tail", liveFirstLines)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", append(args, name)...)
	cmd.WaitDelay = 5 * time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	type stamped struct {
		t    time.Time
		line liveLine
	}
	var mu sync.Mutex
	var all []stamped
	var wg sync.WaitGroup
	read := func(r io.Reader, stream string) {
		defer wg.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			ts, text, _ := strings.Cut(sc.Text(), " ")
			t, err := time.Parse(time.RFC3339Nano, ts)
			if err != nil || !t.After(after) {
				continue
			}
			mu.Lock()
			all = append(all, stamped{t, liveLine{Stream: stream, Time: ts, Text: text}})
			mu.Unlock()
		}
	}
	wg.Add(2)
	go read(stdout, "out")
	go read(stderr, "err")
	wg.Wait()
	if err := cmd.Wait(); err != nil && ctx.Err() != nil {
		return errors.New("docker logs took too long")
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].t.Before(all[j].t) })
	size := 0
	for _, s := range all {
		size += len(s.line.Text) + 1
	}
	for size > logChunkMax && len(all) > 0 {
		size -= len(all[0].line.Text) + 1
		all = all[1:]
		l.Skipped = true
	}
	l.Cursor = cursor
	for _, s := range all {
		l.Lines = append(l.Lines, s.line)
		l.Cursor = s.line.Time
	}
	return nil
}

// ---- removing one component of a deployment (an optional frontend such as the inventory assistant)

type removeComponentSpec struct {
	Code      string `json:"code"`
	Component string `json:"component"`
}

func removeComponentFiles(ctx context.Context, s removeComponentSpec, out io.Writer) error {
	if !reCode.MatchString(s.Code) || !reCode.MatchString(s.Component) {
		return errors.New("bad deployment code or component")
	}
	cs, err := managedContainers(ctx, s.Code, s.Component)
	if err != nil {
		return err
	}
	for _, c := range cs {
		fmt.Fprintf(out, "Removing container %s\n", c.Name)
		if err := docker(ctx, io.Discard, "rm", "-f", c.Name); err != nil {
			return err
		}
	}
	id := routeID(s.Code, s.Component)
	if _, ok := liveUpstreams(ctx)[id]; ok {
		if _, status, err := caddy(ctx, http.MethodDelete, "/id/"+id, nil); err != nil || status >= 300 {
			return fmt.Errorf("removing Caddy route %s failed (%d): %v", id, status, err)
		}
		fmt.Fprintf(out, "Removed Caddy route %s\n", id)
	}
	for _, p := range []string{frontendDir(s.Code, s.Component), componentDir(s.Code, s.Component), envFilePath(s.Code, s.Component)} {
		if filepath.Dir(filepath.Dir(p)) != frontendsDir && filepath.Dir(filepath.Dir(p)) != deploymentsDir {
			return fmt.Errorf("refusing to delete %s", p)
		}
		if _, err := os.Stat(p); err != nil {
			continue
		}
		if err := os.RemoveAll(p); err != nil {
			return err
		}
		fmt.Fprintf(out, "Deleted %s\n", p)
	}
	return nil
}

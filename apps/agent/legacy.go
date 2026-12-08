//go:build linux

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Migrating a client off pm2: the dashboard reads the old backend's .env (to carry its settings over) and, at
// cutover, stops the old pm2 app. These are the only two things the agent ever does to a pm2 app, and only when asked.

type legacyEnvSpec struct {
	Pm2Name string `json:"pm2Name"`
}

type pm2ActionSpec struct {
	Pm2Name string `json:"pm2Name"`
	Action  string `json:"action"`
}

var rePm2Name = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)

// findPm2 looks the app up in pm2's own list, so only a real pm2 app's folder is ever read.
// findPm2 finds a Linux pm2 app: everything that acts on an app (stops it, reads its .env or files) uses it, so pm2
// for Windows's apps are left out.
func findPm2(ctx context.Context, name string) (Pm2Process, error) {
	return findPm2In(ctx, name, false)
}

// findPm2Any also finds pm2 for Windows's apps: for reading their logs, .env and files, and (from 0.16.0) stopping and
// starting them when one moves into containers.
func findPm2Any(ctx context.Context, name string) (Pm2Process, error) {
	return findPm2In(ctx, name, true)
}

func findPm2In(ctx context.Context, name string, windows bool) (Pm2Process, error) {
	if !rePm2Name.MatchString(name) {
		return Pm2Process{}, errors.New("bad pm2 app name")
	}
	procs, perr := collectPm2(ctx)
	for _, p := range procs {
		if p.Name == name && (windows || !p.Windows) {
			return p, nil
		}
	}
	for _, p := range procs {
		if p.Name == name {
			return Pm2Process{}, fmt.Errorf("%s runs under pm2 on Windows, which the agent only reads", name)
		}
	}
	if perr != nil {
		return Pm2Process{}, fmt.Errorf("pm2 app %s not found (%s)", name, *perr)
	}
	return Pm2Process{}, fmt.Errorf("pm2 app %s not found", name)
}

func readLegacyEnv(ctx context.Context, s legacyEnvSpec) (map[string]string, error) {
	// Only reads, so a pm2 for Windows app counts too (its folder through /mnt/c).
	p, err := findPm2Any(ctx, s.Pm2Name)
	if err != nil {
		return nil, err
	}
	dir := appDir(p)
	if dir == "" {
		return nil, fmt.Errorf("pm2 doesn't report a folder for %s", s.Pm2Name)
	}
	path := filepath.Join(dir, ".env")
	info, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("no .env in %s", dir)
	}
	if !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return nil, fmt.Errorf("%s isn't a plain file under 64 KB", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("reading %s: %w", path, err)
	}
	defer f.Close()
	return parseEnv(f), nil
}

// parseEnv reads KEY=value lines the way dotenv does: comments and blank lines skipped, an optional `export `,
// and surrounding quotes removed. Lines that aren't KEY=value are ignored.
func parseEnv(r io.Reader) map[string]string {
	env := map[string]string{}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		k = strings.TrimSpace(k)
		if !ok || !reEnvKey.MatchString(k) {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		} else if i := strings.Index(v, " #"); i >= 0 {
			v = strings.TrimSpace(v[:i]) // trailing comment on an unquoted value
		}
		env[k] = v
	}
	return env
}

func pm2Action(ctx context.Context, s pm2ActionSpec, out io.Writer) error {
	if s.Action != "stop" && s.Action != "start" {
		return errors.New("bad pm2 action")
	}
	p, err := findPm2Any(ctx, s.Pm2Name)
	if err != nil {
		return err
	}
	if p.Windows {
		// Moving a pm2 for Windows client into containers stops its app at the switch (and starts it again on a
		// switch back), with pm2 for Windows itself.
		fmt.Fprintf(out, "pm2 %s %s (pm2 for Windows)\n", s.Action, s.Pm2Name)
		res, err := winPm2(ctx, s.Action, s.Pm2Name)
		fmt.Fprint(out, string(res))
		if err != nil {
			return fmt.Errorf("pm2 %s %s on Windows failed: %w", s.Action, s.Pm2Name, err)
		}
		if s.Action == "stop" {
			return endWinListeners(ctx, p.winListeners, out)
		}
		return nil
	}
	user := "root"
	if p.User != nil && *p.User != "" {
		user = *p.User
	}
	// The name matched pm2's own list and rePm2Name, so it's safe inside the shell command. `pm2 save` keeps the
	// app stopped (or started) across a reboot.
	fmt.Fprintf(out, "pm2 %s %s (as %s)\n", s.Action, s.Pm2Name, user)
	res, err := run(ctx, 60*time.Second, "su", "-", user, "-c", pm2Shell(user, s.Action+" "+s.Pm2Name)+" && "+pm2Shell(user, "save"))
	fmt.Fprint(out, string(res))
	if err != nil {
		return fmt.Errorf("pm2 %s %s failed: %w", s.Action, s.Pm2Name, err)
	}
	return nil
}

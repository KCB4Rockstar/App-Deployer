//go:build linux

package main

// Cleaning up a server once its clients run in containers (serverCleanup, from 0.20.0). The old pm2 apps are
// removed from pm2, and each one's folder is packed into a tar.gz under /opt/deployer/archive (without node_modules, which
// npm can rebuild), checked, and then deleted. pm2's static file servers and its Meilisearch are only taken out of
// pm2: their files stay. The nginx sites the dashboard names are taken out of use (moved, never deleted). pm2 and
// nginx are then stopped and kept from starting at boot once nothing is left for them; nothing is uninstalled.
//
// Works for Linux's pm2 (any user) and for pm2 for Windows under WSL. Only stopped apps are touched: a live client
// always runs, and its switch-over is what stops the old app (Meilisearch and static file servers, which serve no
// client by then, may still be running). A dry run reports all of it and changes nothing.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	archiveRoot     = "/opt/deployer/archive"
	nginxDisabledTo = "/etc/nginx/vec-disabled"
)

type cleanupApp struct {
	Name    string `json:"name"`
	Windows bool   `json:"windows"`
	// KeepFiles: only take it out of pm2 (a static file server, Meilisearch); its folder stays.
	KeepFiles bool `json:"keepFiles"`
}

type serverCleanupSpec struct {
	DryRun bool         `json:"dryRun"`
	Apps   []cleanupApp `json:"apps"`
	Sites  []string     `json:"sites"`
}

func (s serverCleanupSpec) validate() error {
	if len(s.Apps) == 0 && len(s.Sites) == 0 {
		return errors.New("nothing to clean up")
	}
	for _, a := range s.Apps {
		if !rePm2Name.MatchString(a.Name) {
			return fmt.Errorf("bad pm2 app name %q", a.Name)
		}
	}
	for _, f := range s.Sites {
		if filepath.Clean(f) != f || !(strings.HasPrefix(f, "/etc/nginx/sites-enabled/") || strings.HasPrefix(f, "/etc/nginx/conf.d/")) || strings.Count(f, "/") != 4 {
			return fmt.Errorf("not an nginx site file: %q", f)
		}
	}
	return nil
}

// Folders that are never removed as an app's folder, even if pm2 says an app ran there.
var protectedDirs = map[string]bool{
	"/": true, "/root": true, "/home": true, "/opt": true, "/srv": true, "/var": true, "/var/www": true, "/usr": true,
	"/usr/local": true, "/etc": true, "/tmp": true, "/mnt": true, "/mnt/c": true, "/mnt/c/Users": true,
	"/mnt/c/Program Files": true, "/mnt/c/Program Files (x86)": true, "/mnt/c/ProgramData": true, "/mnt/c/Windows": true,
}

// removableDir says why an app's folder can't be removed, or "" when it can: a real folder with the app's
// package.json, not a system or home folder, nothing of the agent's inside, and no app that stays running from it.
func removableDir(dir string, keptDirs []string) string {
	if dir == "" || !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return "pm2 doesn't report a clear folder for it"
	}
	parts := strings.Split(strings.Trim(dir, "/"), "/")
	switch {
	case protectedDirs[dir], len(parts) < 2:
		return "it's a system folder"
	case parts[0] == "home" && len(parts) == 2, len(parts) == 4 && strings.HasPrefix(dir, "/mnt/c/Users/"):
		return "it's a user's home folder"
	case strings.HasPrefix(dir+"/", "/opt/deployer/"), strings.HasPrefix(dir+"/", "/etc/"), strings.HasPrefix(dir+"/", "/usr/"),
		strings.HasPrefix(dir+"/", "/var/lib/"), strings.HasPrefix(dir+"/", "/mnt/c/Windows/"):
		return "it's inside a system or agent folder"
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
		return "it's not a folder (or is already gone)"
	}
	if _, err := os.Stat(filepath.Join(dir, "package.json")); err != nil {
		return "it has no package.json, so it may not be the app's own folder"
	}
	for _, k := range keptDirs {
		if k == dir || strings.HasPrefix(k+"/", dir+"/") || strings.HasPrefix(dir+"/", k+"/") {
			return "another pm2 app that stays uses it"
		}
	}
	return ""
}

// folderSize: bytes the archive would read (node_modules left out).
func folderSize(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() && d.Name() == "node_modules" {
			return filepath.SkipDir
		}
		if d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				n += info.Size()
			}
		}
		return nil
	})
	return n
}

func serverCleanup(ctx context.Context, s serverCleanupSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	if s.DryRun {
		fmt.Fprintln(out, "Dry run: nothing is changed.")
	}
	procs, perr := collectPm2(ctx)
	if perr != nil && len(procs) == 0 && len(s.Apps) > 0 {
		return fmt.Errorf("pm2's list can't be read: %s", *perr)
	}

	// The apps to remove, as pm2 lists them now; and the folders of every app that stays.
	type target struct {
		cleanupApp
		p   Pm2Process
		dir string
	}
	var targets []target
	removing := map[string]bool{}
	for _, a := range s.Apps {
		var found *Pm2Process
		for i := range procs {
			if procs[i].Name == a.Name && procs[i].Windows == a.Windows {
				found = &procs[i]
				break
			}
		}
		if found == nil {
			fmt.Fprintf(out, "- %s: not in pm2's list any more, skipped\n", a.Name)
			continue
		}
		// A client's app must already be stopped (its switch-over does that). pm2's Meilisearch and static file
		// servers serve no client once the backends are stopped, so they're stopped here with pm2 delete.
		if !a.KeepFiles && (found.Status == "online" || found.Status == "launching") {
			return fmt.Errorf("%s is running. Only stopped apps are cleaned up: a running one may still serve a client", a.Name)
		}
		removing[fmt.Sprint(a.Windows, a.Name)] = true
		targets = append(targets, target{cleanupApp: a, p: *found, dir: appDir(*found)})
	}
	var keptDirs []string
	for _, p := range procs {
		if !removing[fmt.Sprint(p.Windows, p.Name)] && appDir(p) != "" {
			keptDirs = append(keptDirs, appDir(p))
		}
	}

	// Folders: each archived once, even when two apps share one.
	type folder struct {
		dir  string
		apps []string
		size int64
	}
	var folders []*folder
	byDir := map[string]*folder{}
	for _, t := range targets {
		if t.KeepFiles {
			continue
		}
		if why := removableDir(t.dir, keptDirs); why != "" {
			fmt.Fprintf(out, "- %s: its folder %s stays (%s)\n", t.Name, orUnknown(t.dir), why)
			continue
		}
		if f := byDir[t.dir]; f != nil {
			f.apps = append(f.apps, t.Name)
			continue
		}
		f := &folder{dir: t.dir, apps: []string{t.Name}, size: folderSize(t.dir)}
		byDir[t.dir] = f
		folders = append(folders, f)
	}
	archiveDir := filepath.Join(archiveRoot, "pm2-"+time.Now().Format("2006-01-02"))
	var need int64
	for _, f := range folders {
		need += f.size
	}
	if len(folders) > 0 {
		free := int64(-1)
		if n, err := freeBytes(filepath.Dir(archiveRoot)); err == nil {
			free = int64(n)
		}
		fmt.Fprintf(out, "Archives go to %s: up to %s to pack (node_modules left out), %s free.\n", archiveDir, humanBytes(need), humanBytes(free))
		// Compressed archives are smaller than this; asking for the full size plus 1 GB keeps the disk from filling.
		if free >= 0 && free < need+1<<30 {
			return fmt.Errorf("not enough free disk for the archives: %s free, up to %s needed plus 1 GB to spare", humanBytes(free), humanBytes(need))
		}
	}

	// 1. pm2: remove each app (it's already stopped).
	for _, t := range targets {
		what := "removed from pm2, its folder archived then deleted"
		if t.KeepFiles {
			what = "removed from pm2, its files kept"
		} else if byDir[t.dir] == nil {
			what = "removed from pm2, its folder kept"
		}
		where := "pm2"
		if t.Windows {
			where = "pm2 for Windows"
		} else if t.p.User != nil {
			where = "pm2 (" + *t.p.User + ")"
		}
		fmt.Fprintf(out, "• %s on %s: %s\n", t.Name, where, what)
		if s.DryRun {
			continue
		}
		if err := pm2Delete(ctx, t.p, out); err != nil {
			return err
		}
	}

	// 2. Folders: pack, check the archive reads back, then delete.
	for _, f := range folders {
		dest := filepath.Join(archiveDir, archiveName(f.dir))
		fmt.Fprintf(out, "• %s (%s, for %s) → %s, then deleted\n", f.dir, humanBytes(f.size), strings.Join(f.apps, ", "), dest)
		if s.DryRun {
			continue
		}
		if err := archiveFolder(ctx, f.dir, dest, out); err != nil {
			return fmt.Errorf("archiving %s: %w (the folder is kept)", f.dir, err)
		}
		if err := os.RemoveAll(f.dir); err != nil {
			return fmt.Errorf("deleting %s after archiving it: %w", f.dir, err)
		}
	}

	// 3. pm2 daemons with nothing left: stopped, and kept from starting at boot. pm2 itself stays installed.
	if !s.DryRun && len(targets) > 0 {
		procs, _ = collectPm2(ctx)
	}
	users := map[string]bool{}
	winTouched := false
	pm2User := func(p Pm2Process) string {
		if p.User != nil && *p.User != "" {
			return *p.User
		}
		return "root"
	}
	for _, t := range targets {
		if t.Windows {
			winTouched = true
		} else {
			users[pm2User(t.p)] = true
		}
	}
	userList := make([]string, 0, len(users))
	for u := range users {
		userList = append(userList, u)
	}
	sort.Strings(userList)
	for _, u := range userList {
		left := 0
		for _, p := range procs {
			if !p.Windows && pm2User(p) == u && (!s.DryRun || !removing[fmt.Sprint(false, p.Name)]) {
				left++
			}
		}
		if left > 0 {
			fmt.Fprintf(out, "• pm2 (%s) keeps running: %d app(s) left in it\n", u, left)
			continue
		}
		unit := "pm2-" + u
		fmt.Fprintf(out, "• pm2 (%s) has nothing left: stopped, and %s no longer starts at boot\n", u, unit)
		if s.DryRun {
			continue
		}
		res, err := run(ctx, 60*time.Second, "su", "-", u, "-c", pm2Shell(u, "kill"))
		fmt.Fprint(out, string(res))
		if err != nil {
			fmt.Fprintf(out, "  pm2 kill: %v\n", err)
		}
		if unitExists(ctx, unit) {
			res, err := run(ctx, 60*time.Second, "systemctl", "disable", "--now", unit)
			fmt.Fprint(out, string(res))
			if err != nil {
				return fmt.Errorf("disabling %s: %w", unit, err)
			}
		}
	}
	if winTouched {
		left := 0
		for _, p := range procs {
			if p.Windows && (!s.DryRun || !removing[fmt.Sprint(true, p.Name)]) {
				left++
			}
		}
		if left > 0 {
			fmt.Fprintf(out, "• pm2 for Windows keeps running: %d app(s) left in it\n", left)
		} else {
			fmt.Fprintln(out, "• pm2 for Windows has nothing left: stopped. Whatever starts it with Windows is left as it is; it has nothing to start.")
			if !s.DryRun {
				res, err := winRunFor(ctx, 90*time.Second, winCmd, "/d", "/c", "pm2 kill")
				fmt.Fprint(out, string(res))
				if err != nil {
					fmt.Fprintf(out, "  pm2 kill on Windows: %v\n", err)
				}
			}
		}
	}

	// 4. nginx: the named sites are moved out of use, then nginx is reloaded, or stopped once nothing is left.
	if len(s.Sites) > 0 {
		if err := cleanupNginx(ctx, s.Sites, s.DryRun, out); err != nil {
			return err
		}
	}
	if s.DryRun {
		fmt.Fprintln(out, "Dry run done.")
	} else {
		fmt.Fprintln(out, "Cleanup done.")
	}
	return nil
}

func pm2Delete(ctx context.Context, p Pm2Process, out io.Writer) error {
	if p.Windows {
		res, err := winRunFor(ctx, 90*time.Second, winCmd, "/d", "/c", "pm2 delete "+p.Name+" && pm2 save --force")
		fmt.Fprint(out, string(res))
		if err != nil {
			return fmt.Errorf("pm2 delete %s on Windows: %w", p.Name, err)
		}
		return nil
	}
	user := "root"
	if p.User != nil && *p.User != "" {
		user = *p.User
	}
	res, err := run(ctx, 60*time.Second, "su", "-", user, "-c", pm2Shell(user, "delete "+p.Name)+" && "+pm2Shell(user, "save --force"))
	fmt.Fprint(out, string(res))
	if err != nil {
		return fmt.Errorf("pm2 delete %s: %w", p.Name, err)
	}
	return nil
}

// archiveName: the folder's path as one file name (/root/rmy -> root_rmy.tar.gz), so two apps never collide.
func archiveName(dir string) string {
	n := strings.NewReplacer("/", "_", " ", "-").Replace(strings.Trim(dir, "/"))
	return n + ".tar.gz"
}

func archiveFolder(ctx context.Context, dir, dest string, out io.Writer) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	if _, err := os.Stat(dest); err == nil {
		return fmt.Errorf("%s already exists", dest)
	}
	tmp := dest + ".part"
	_ = os.Remove(tmp)
	cmd := exec.CommandContext(ctx, "tar", "-czf", tmp, "--exclude=node_modules", "-C", filepath.Dir(dir), filepath.Base(dir))
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Run(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("tar: %w", err)
	}
	// The whole archive must read back before anything is deleted.
	check := exec.CommandContext(ctx, "tar", "-tzf", tmp)
	check.Stdout, check.Stderr = io.Discard, out
	if err := check.Run(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("the archive doesn't read back: %w", err)
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, dest); err != nil {
		return err
	}
	if st, err := os.Stat(dest); err == nil {
		fmt.Fprintf(out, "  archived: %s\n", humanBytes(st.Size()))
	}
	return nil
}

func cleanupNginx(ctx context.Context, sites []string, dryRun bool, out io.Writer) error {
	seen := map[string]bool{}
	type moved struct{ from, to string }
	var done []moved
	for _, f := range sites {
		if seen[f] {
			continue
		}
		seen[f] = true
		st, err := os.Lstat(f)
		if err != nil {
			fmt.Fprintf(out, "- nginx site %s: already gone\n", f)
			continue
		}
		if st.Mode()&os.ModeSymlink != 0 {
			fmt.Fprintf(out, "• nginx site %s: link removed (its file in sites-available stays)\n", f)
		} else {
			fmt.Fprintf(out, "• nginx site %s: moved to %s\n", f, nginxDisabledTo)
		}
		if dryRun {
			continue
		}
		if err := os.MkdirAll(nginxDisabledTo, 0o755); err != nil {
			return err
		}
		to := filepath.Join(nginxDisabledTo, strings.ReplaceAll(strings.TrimPrefix(f, "/etc/nginx/"), "/", "_"))
		if _, err := os.Lstat(to); err == nil {
			to += "." + time.Now().Format("20060102150405")
		}
		// A link is kept as a link in vec-disabled too, so putting a site back is moving it back.
		if err := os.Rename(f, to); err != nil {
			return fmt.Errorf("moving %s: %w", f, err)
		}
		done = append(done, moved{f, to})
	}

	enabled, _ := filepath.Glob("/etc/nginx/sites-enabled/*")
	conf, _ := filepath.Glob("/etc/nginx/conf.d/*.conf")
	var left []string
	for _, f := range append(enabled, conf...) {
		if seen[f] || filepath.Base(f) == "default" {
			continue
		}
		left = append(left, f)
	}
	if len(left) > 0 {
		fmt.Fprintf(out, "• nginx keeps running for %d other site(s): %s\n", len(left), strings.Join(left, ", "))
		if dryRun || len(done) == 0 {
			return nil
		}
		if res, err := run(ctx, 30*time.Second, "nginx", "-t"); err != nil {
			fmt.Fprint(out, string(res))
			for _, m := range done {
				_ = os.Rename(m.to, m.from)
			}
			return errors.New("nginx's configuration doesn't check out without those sites, so they were put back")
		}
		return reloadNginx(ctx, out)
	}
	fmt.Fprintln(out, "• nginx has no sites of ours left: stopped, and it no longer starts at boot (certbot's renewal timer too)")
	if dryRun {
		return nil
	}
	if unitExists(ctx, "nginx") {
		res, err := run(ctx, 60*time.Second, "systemctl", "disable", "--now", "nginx")
		fmt.Fprint(out, string(res))
		if err != nil {
			return fmt.Errorf("stopping nginx: %w", err)
		}
	}
	if unitExists(ctx, "certbot.timer") {
		res, _ := run(ctx, 30*time.Second, "systemctl", "disable", "--now", "certbot.timer")
		fmt.Fprint(out, string(res))
	}
	if unitExists(ctx, "snap.certbot.renew.timer") {
		res, _ := run(ctx, 30*time.Second, "systemctl", "disable", "--now", "snap.certbot.renew.timer")
		fmt.Fprint(out, string(res))
	}
	return nil
}

// unitExists: systemd knows the unit (installed, enabled or not).
func unitExists(ctx context.Context, unit string) bool {
	out, err := run(ctx, 10*time.Second, "systemctl", "list-unit-files", "--no-legend", unit+func() string {
		if strings.Contains(unit, ".") {
			return ""
		}
		return ".service"
	}())
	return err == nil && strings.TrimSpace(string(out)) != ""
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}

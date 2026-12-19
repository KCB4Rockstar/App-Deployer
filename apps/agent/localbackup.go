//go:build linux

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Backups of the databases pm2 apps use on a local server (a machine at a client's site, whose Postgres runs on the
// machine itself). The database is found from the backend's .env (DB2_*), the dump is written to this machine's disk
// first (quick, whatever the site's internet is like), and then, when the dashboard asks, uploaded to the backup
// bucket in parts. The password never leaves the machine: the agent reads it from the .env each time.

const localBackupDir = "/var/backups/deployer-agent"

// LocalDatabase is one database the server's pm2 apps use, reported in the inventory.
type LocalDatabase struct {
	Pm2Names []string `json:"pm2Names"`
	Host     string   `json:"host"`
	Port     int      `json:"port"`
	Database string   `json:"database"`
	Username string   `json:"username"`
	// OnMachine: the host is this machine (localhost or one of its addresses).
	OnMachine bool `json:"onMachine"`
	// Windows: used by a pm2 for Windows app; backed up with Windows' own pg_dump. Restores and staging copies
	// (which need Postgres's superuser) aren't done for it.
	Windows   bool        `json:"windows,omitempty"`
	// Deployments: dashboard clients in containers here whose settings name it (from 0.15.0).
	Deployments []string `json:"deployments,omitempty"`
	SizeBytes *int64      `json:"sizeBytes"`
	SizeError *string     `json:"sizeError"`
	Dumps     []LocalDump `json:"dumps"`
}

type LocalDump struct {
	File      string `json:"file"`
	SizeBytes int64  `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
}

var reComponentKey = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)

// connFor finds a local database's settings: from a dashboard deployment's env file (code and component: a client
// that moved off pm2 into containers here, from agent 0.14.4), or from a pm2 app's .env. pm2 for Windows's apps
// only count when windows is allowed (reading their database is fine; acting on it isn't). `from` names the source
// for messages.
func connFor(ctx context.Context, pm2Name, code, component string, windows bool) (c dbConn, from string, err error) {
	var env map[string]string
	if code != "" {
		if !reCode.MatchString(code) || !reComponentKey.MatchString(component) {
			return c, "", errors.New("bad deployment code or component")
		}
		from = fmt.Sprintf("%s's %s settings", code, component)
		f, err := os.Open(envFilePath(code, component))
		if err != nil {
			return c, "", fmt.Errorf("%s aren't on this machine (%w)", from, err)
		}
		defer f.Close()
		env = withDatabaseURL(parseEnv(f))
	} else {
		from = pm2Name + "'s .env"
		p, err := findPm2In(ctx, pm2Name, windows)
		if err != nil {
			return c, "", err
		}
		if env = appEnv(p); env == nil {
			return c, "", fmt.Errorf("no readable .env in %s's folder (only vec-* app folders are read)", pm2Name)
		}
		c.windows = p.Windows
	}
	w := c.windows
	c, ok := connFromEnv(env)
	if !ok {
		return c, "", fmt.Errorf("the database settings (DB2_*) in %s aren't complete", from)
	}
	c.windows = w
	if code != "" {
		c.windows = windowsPostgres(c)
	}
	return c, from, nil
}

type localBackupSpec struct {
	// Where the database's settings are: a pm2 app's .env, or a deployment's env file (code + component).
	Code      string `json:"code,omitempty"`
	Component string `json:"component,omitempty"`
	Pm2Name   string `json:"pm2Name"`
	Database string `json:"database"`
	Reason   string `json:"reason"`   // nightly | manual | pre-restore
	KeepDays int    `json:"keepDays"` // dumps older than this are deleted after a new one succeeds
}

type uploadLocalSpec struct {
	Database string   `json:"database"`
	Port     int      `json:"port"`
	File     string   `json:"file"`
	PartSize int      `json:"partSize"`
	PartURLs []string `json:"partUrls"`
}

var reDumpFile = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}-\d{8}-\d{6}-(nightly|manual|pre-restore)\.dump$`)

// dbConn is what an app's .env says about its database.
type dbConn struct {
	host, user, password, database, sslmode string
	port                                    int
	// windows: a Windows app's database, reached with Windows' own Postgres programs (see windows.go).
	windows bool
}

func connFromEnv(env map[string]string) (dbConn, bool) {
	c := dbConn{host: env["DB2_HOST"], user: env["DB2_USERNAME"], password: env["DB2_PASSWORD"], database: env["DB2_DATABASE"], sslmode: "prefer"}
	c.port, _ = strconv.Atoi(env["DB2_PORT"])
	if c.port == 0 {
		c.port = 5432
	}
	if c.host == "" {
		c.host = "localhost"
	}
	if env["DB2_SSL"] == "false" {
		c.sslmode = "disable"
	}
	ok := reDBHost.MatchString(c.host) && reDBName.MatchString(c.database) && reDBUser.MatchString(c.user) && c.port > 0 && c.port < 65536
	return c, ok
}

func (c dbConn) key() string { return fmt.Sprintf("%s-%d", c.database, c.port) }

func (c dbConn) env() []string {
	return append(os.Environ(), "PGPASSWORD="+c.password, "PGSSLMODE="+c.sslmode, "PGCONNECT_TIMEOUT=10")
}

func (c dbConn) args() []string {
	return []string{"--host", c.host, "--port", strconv.Itoa(c.port), "--username", c.user, "--dbname", c.database}
}

// appEnv reads the .env in a pm2 app's folder (nil if there isn't a readable one). Only the folders of Varion's own
// apps count (vec-core-backend and other vec-* repos, which have their own .env): a .env anywhere else, such as a
// copy kept in /root that another app happens to start from, isn't an app's settings.
func appEnv(p Pm2Process) map[string]string {
	if p.Cwd == nil || *p.Cwd == "" {
		return nil
	}
	dir := *p.Cwd
	if p.Windows {
		dir = linuxPath(dir) // C:\VEC\vec-core-backend -> /mnt/c/VEC/vec-core-backend
	}
	if dir == "" || !strings.HasPrefix(filepath.Base(dir), "vec-") {
		return nil
	}
	path := filepath.Join(dir, ".env")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseEnv(f)
}

// pgTool finds the newest installed copy of a Postgres client program. The server packages put each version's
// programs in /usr/lib/postgresql/<version>/bin; a newer pg_dump can dump an older server, not the other way round.
func pgTool(name string) (string, error) {
	paths, _ := filepath.Glob("/usr/lib/postgresql/*/bin/" + name)
	sort.Slice(paths, func(i, j int) bool { return pgVersionOf(paths[i]) > pgVersionOf(paths[j]) })
	if len(paths) > 0 {
		return paths[0], nil
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	return "", fmt.Errorf("%s isn't installed on this machine (it comes with Postgres, or: apt install postgresql-client)", name)
}

func pgVersionOf(path string) float64 {
	v, _ := strconv.ParseFloat(filepath.Base(filepath.Dir(filepath.Dir(path))), 64)
	return v
}

// pgDumpVersion reports the pg_dump that backups would use, e.g. "pg_dump (PostgreSQL) 16.4".
func pgDumpVersion(ctx context.Context) *string {
	p, err := pgTool("pg_dump")
	if err != nil {
		return nil
	}
	out, err := run(ctx, 5*time.Second, p, "--version")
	if err != nil {
		return nil
	}
	return strPtr(strings.TrimSpace(string(out)))
}

// isThisMachine: localhost, or one of this machine's own addresses.
func isThisMachine(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.Equal(ip) {
			return true
		}
	}
	return false
}

// Database sizes are asked for once an hour (ten minutes after a failure), not at every inventory.
type sizeEntry struct {
	size *int64
	err  *string
	at   time.Time
}

var (
	sizeMu    sync.Mutex
	sizeCache = map[string]sizeEntry{}
)

func databaseSize(ctx context.Context, c dbConn) (*int64, *string) {
	k := c.host + "/" + c.key()
	sizeMu.Lock()
	e, ok := sizeCache[k]
	sizeMu.Unlock()
	if ok && (time.Since(e.at) < 10*time.Minute || (e.err == nil && time.Since(e.at) < time.Hour)) {
		return e.size, e.err
	}
	e = sizeEntry{at: time.Now()}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd, err := c.pgCommand(cctx, "psql", append([]string{"-X", "-At", "-c", "select(pg_database_size(current_database()))"}, c.args()...)...)
	if err != nil {
		e.err = strPtr(err.Error())
	} else {
		cmd.WaitDelay = 5 * time.Second
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		cancel()
		if err != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			e.err = strPtr(firstLine(msg))
		} else if n, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64); err == nil {
			e.size = &n
		} else {
			e.err = strPtr("couldn't read the size")
		}
	}
	sizeMu.Lock()
	sizeCache[k] = e
	sizeMu.Unlock()
	return e.size, e.err
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return strings.TrimPrefix(s, "psql: ")
}

// collectDatabases lists the databases in the pm2 apps' .env files, with their size (for ones on this machine) and
// the dumps kept here.
func collectDatabases(ctx context.Context, pm2 []Pm2Process) []LocalDatabase {
	var out []LocalDatabase
	index := map[string]int{}
	for _, p := range pm2 {
		env := appEnv(p)
		if env == nil || env["DB2_DATABASE"] == "" {
			continue
		}
		c, ok := connFromEnv(env)
		if !ok {
			continue
		}
		c.windows = p.Windows
		k := c.host + "/" + c.key()
		if i, seen := index[k]; seen {
			out[i].Pm2Names = append(out[i].Pm2Names, p.Name)
			continue
		}
		index[k] = len(out)
		// A Windows app's localhost is Windows itself: the same machine, reached through Windows' own programs.
		d := LocalDatabase{Pm2Names: []string{p.Name}, Host: c.host, Port: c.port, Database: c.database, Username: c.user, OnMachine: isThisMachine(c.host), Windows: c.windows}
		if d.OnMachine {
			d.SizeBytes, d.SizeError = databaseSize(ctx, c)
		}
		d.Dumps = listDumps(c.key())
		out = append(out, d)
	}
	// On a local machine, clients that moved into containers keep using its Postgres: their deployments' settings
	// name the database (the pm2 app that used it may be stopped or gone). An app deployment's name it in DATABASE_URL.
	if hostNet() {
		files, _ := filepath.Glob(filepath.Join(deploymentsDir, "*", "*.env"))
		for _, file := range files {
			code := filepath.Base(filepath.Dir(file))
			f, err := os.Open(file)
			if err != nil {
				continue
			}
			env := withDatabaseURL(parseEnv(f))
			f.Close()
			if env["DB2_DATABASE"] == "" {
				continue
			}
			c, ok := connFromEnv(env)
			if !ok {
				continue
			}
			k := c.host + "/" + c.key()
			if i, seen := index[k]; seen {
				if !slices.Contains(out[i].Deployments, code) {
					out[i].Deployments = append(out[i].Deployments, code)
				}
				continue
			}
			index[k] = len(out)
			c.windows = windowsPostgres(c)
			d := LocalDatabase{Pm2Names: []string{}, Deployments: []string{code}, Host: c.host, Port: c.port, Database: c.database, Username: c.user, OnMachine: isThisMachine(c.host), Windows: c.windows}
			if d.OnMachine {
				d.SizeBytes, d.SizeError = databaseSize(ctx, c)
			}
			d.Dumps = listDumps(c.key())
			out = append(out, d)
		}
	}
	return out
}

func listDumps(key string) []LocalDump {
	dumps := []LocalDump{}
	entries, err := os.ReadDir(filepath.Join(localBackupDir, key))
	if err != nil {
		return dumps
	}
	for _, e := range entries {
		if !reDumpFile.MatchString(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		dumps = append(dumps, LocalDump{File: e.Name(), SizeBytes: info.Size(), CreatedAt: info.ModTime().UTC().Format(time.RFC3339)})
	}
	sort.Slice(dumps, func(i, j int) bool { return dumps[i].File > dumps[j].File })
	return dumps
}

func freeBytes(dir string) (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, err
	}
	return st.Bavail * uint64(st.Bsize), nil
}

// localBackup dumps the database a pm2 app uses to this machine's disk and returns the file's name and size.
func localBackup(ctx context.Context, s localBackupSpec, out io.Writer) (map[string]string, error) {
	if s.Reason != "nightly" && s.Reason != "manual" && s.Reason != "pre-restore" {
		return nil, errors.New("bad reason")
	}
	if s.KeepDays < 1 || s.KeepDays > 365 {
		return nil, errors.New("bad number of days to keep")
	}
	// A backup only reads, so pm2 for Windows's apps count too (their database is dumped with Windows' pg_dump).
	c, from, err := connFor(ctx, s.Pm2Name, s.Code, s.Component, true)
	if err != nil {
		return nil, err
	}
	if c.database != s.Database {
		return nil, fmt.Errorf("%s now name database %s, not %s; refresh the page", from, c.database, s.Database)
	}
	pgDump, err := pgTool("pg_dump")
	if c.windows {
		pgDump, err = winPgTool("pg_dump")
	}
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(localBackupDir, c.key())
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(localBackupDir, 0o700)

	// Room for the dump: a compressed dump is smaller than the database, so its size plus 1 GB to spare is plenty.
	size, sizeErr := databaseSize(ctx, c)
	free, err := freeBytes(dir)
	if err == nil {
		need := uint64(1 << 30)
		if size != nil {
			need += uint64(*size)
		}
		if free < need {
			return nil, fmt.Errorf("not enough disk space: %s free, %s needed (the database's size and 1 GB to spare)", humanBytes(int64(free)), humanBytes(int64(need)))
		}
	}
	if size != nil {
		fmt.Fprintf(out, "Database %s on %s:%d is %s; %s free on the disk\n", c.database, c.host, c.port, humanBytes(*size), humanBytes(int64(free)))
	} else if sizeErr != nil {
		fmt.Fprintf(out, "Database %s on %s:%d (size unknown: %s)\n", c.database, c.host, c.port, *sizeErr)
	}
	if c.windows {
		ver, _ := winRun(ctx, pgDump, "--version")
		fmt.Fprintf(out, "Using Windows' %s (%s)\n", pgDump, strings.TrimSpace(string(ver)))
	} else {
		ver, _ := run(ctx, 5*time.Second, pgDump, "--version")
		fmt.Fprintf(out, "Using %s (%s)\n", pgDump, strings.TrimSpace(string(ver)))
	}

	name := fmt.Sprintf("%s-%s-%s.dump", c.database, time.Now().UTC().Format("20060102-150405"), s.Reason)
	final := filepath.Join(dir, name)
	partial := final + ".partial"
	// The password reaches pg_dump through its environment, never the command line.
	cmd, err := c.pgCommand(ctx, "pg_dump", append([]string{"--format=custom", "--no-owner", "--no-acl"}, c.args()...)...)
	if err != nil {
		return nil, err
	}
	cmd.Stderr = out
	if c.windows {
		// Windows' pg_dump can't write into WSL's folders: it writes to its output, which goes into the file here.
		f, err := os.OpenFile(partial, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		cmd.Stdout = f
	} else {
		cmd.Args = append(cmd.Args, "--file", partial)
		cmd.Stdout = out
	}
	cmd.WaitDelay = 10 * time.Second
	started := time.Now()
	fmt.Fprintf(out, "\n==> Dumping to %s\n", final)
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				if info, err := os.Stat(partial); err == nil {
					fmt.Fprintf(out, "  %s written so far\n", humanBytes(info.Size()))
				}
			}
		}
	}()
	err = cmd.Run()
	close(done)
	if err != nil {
		os.Remove(partial)
		return nil, fmt.Errorf("pg_dump failed: %w", err)
	}
	head := make([]byte, 5)
	if f, err := os.Open(partial); err == nil {
		_, _ = io.ReadFull(f, head)
		f.Close()
	}
	if string(head) != "PGDMP" {
		os.Remove(partial)
		return nil, errors.New("pg_dump didn't produce a custom-format dump")
	}
	if err := os.Rename(partial, final); err != nil {
		return nil, err
	}
	info, err := os.Stat(final)
	if err != nil {
		return nil, err
	}
	fmt.Fprintf(out, "Done: %s in %s\n", humanBytes(info.Size()), time.Since(started).Round(time.Second))
	pruneDumps(dir, name, s.KeepDays, out)
	return map[string]string{"file": name, "sizeBytes": strconv.FormatInt(info.Size(), 10), "database": c.database, "port": strconv.Itoa(c.port), "host": c.host}, nil
}

// pruneDumps deletes dumps older than keepDays (never the one just made) and partial files left by a cut-off dump.
func pruneDumps(dir, keep string, keepDays int, out io.Writer) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-time.Duration(keepDays) * 24 * time.Hour)
	for _, e := range entries {
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || e.Name() == keep {
			continue
		}
		old := reDumpFile.MatchString(e.Name()) && info.ModTime().Before(cutoff)
		stale := strings.HasSuffix(e.Name(), ".dump.partial") && time.Since(info.ModTime()) > 24*time.Hour
		if old || stale {
			if os.Remove(filepath.Join(dir, e.Name())) == nil {
				fmt.Fprintf(out, "Deleted %s (older than %d days)\n", e.Name(), keepDays)
			}
		}
	}
}

// uploadLocalBackup uploads a dump kept on this machine to the backup bucket, one part per pre-signed URL. A part
// that's cut off is sent again (up to 10 times, waiting longer each time); a part only fails when nothing moves for
// two minutes, however slow the link is.
// deleteLocalDump (from 0.30.0) deletes one dump the agent made, when its backup is deleted from the dashboard's
// Backups page. Only a file named as the agent names its dumps, in its own backup folder for that database. A dump
// already gone counts as deleted; data says whether there was one ("deleted": "true" or "false").
type deleteDumpSpec struct {
	Database string `json:"database"`
	Port     int    `json:"port"`
	File     string `json:"file"`
}

func deleteLocalDump(s deleteDumpSpec) (map[string]string, error) {
	if !reDBName.MatchString(s.Database) || s.Port < 1 || s.Port > 65535 || !reDumpFile.MatchString(s.File) {
		return nil, errors.New("bad backup file")
	}
	path := filepath.Join(localBackupDir, fmt.Sprintf("%s-%d", s.Database, s.Port), s.File)
	if err := os.Remove(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]string{"deleted": "false"}, nil
		}
		return nil, err
	}
	return map[string]string{"deleted": "true"}, nil
}

func uploadLocalBackup(ctx context.Context, s uploadLocalSpec, out io.Writer) error {
	switch {
	case !reDBName.MatchString(s.Database), s.Port < 1, s.Port > 65535, !reDumpFile.MatchString(s.File):
		return errors.New("bad backup file")
	case s.PartSize < 5<<20, s.PartSize > 512<<20, len(s.PartURLs) == 0, len(s.PartURLs) > 10000:
		return errors.New("bad part list")
	}
	for _, u := range s.PartURLs {
		if !reSpacesURL.MatchString(u) {
			return errors.New("backups only go to DigitalOcean Spaces")
		}
	}
	path := filepath.Join(localBackupDir, fmt.Sprintf("%s-%d", s.Database, s.Port), s.File)
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("the dump isn't on this machine any more (%s)", s.File)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	parts := int((info.Size() + int64(s.PartSize) - 1) / int64(s.PartSize))
	if parts != len(s.PartURLs) {
		return fmt.Errorf("the dump needs %d parts, %d links were given", parts, len(s.PartURLs))
	}
	fmt.Fprintf(out, "Uploading %s (%s) in %d part(s) of up to %s\n", s.File, humanBytes(info.Size()), parts, humanBytes(int64(s.PartSize)))
	started := time.Now()
	buf := make([]byte, s.PartSize)
	var sent int64
	for i, u := range s.PartURLs {
		n, err := io.ReadFull(f, buf)
		if err != nil && err != io.ErrUnexpectedEOF {
			return fmt.Errorf("reading the dump: %w", err)
		}
		for attempt := 1; ; attempt++ {
			err = putPart(ctx, u, buf[:n])
			if err == nil {
				break
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if attempt == 10 {
				return fmt.Errorf("part %d of %d: %w", i+1, parts, err)
			}
			wait := time.Duration(attempt*15) * time.Second
			fmt.Fprintf(out, "  part %d interrupted (%v); sending it again in %s (try %d of 10)\n", i+1, err, wait, attempt+1)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(wait):
			}
		}
		sent += int64(n)
		rate := humanBytes(int64(float64(sent) / time.Since(started).Seconds()))
		fmt.Fprintf(out, "Part %d of %d uploaded (%s of %s, %s/s)\n", i+1, parts, humanBytes(sent), humanBytes(info.Size()), rate)
	}
	fmt.Fprintf(out, "\nUploaded in %s\n", time.Since(started).Round(time.Second))
	return nil
}

// putPart sends one part, giving up only when nothing has been sent for downloadStall.
func putPart(ctx context.Context, target string, data []byte) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case now := <-t.C:
				if now.Sub(time.Unix(0, last.Load())) > downloadStall {
					cancel(errors.New("nothing was sent for 2 minutes"))
					return
				}
			}
		}
	}()
	var got atomic.Int64
	body := &progressReader{r: bytes.NewReader(data), got: &got, last: &last}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, body)
	if err != nil {
		return errors.New("bad upload link")
	}
	req.ContentLength = int64(len(data))
	res, err := http.DefaultClient.Do(req)
	// net/http errors quote the URL, and a pre-signed URL is a credential: keep only the cause.
	var uerr *url.Error
	if errors.As(err, &uerr) {
		err = uerr.Err
	}
	if err != nil {
		if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
			return cause
		}
		return err
	}
	defer res.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 512))
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d: %s", res.StatusCode, bytes.TrimSpace(msg))
	}
	return nil
}

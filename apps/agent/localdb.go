//go:build linux

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A staging copy of a local client's database, for moving the client from pm2 to containers on the same machine:
// <db>_staging on the machine's own Postgres, a full copy (owners and grants as they are), which the new backend is
// tested against while the pm2 app keeps using the real one. Only a database named <db>_staging is ever created or
// dropped here, and only next to the database the pm2 app's .env names.
//
// It runs as the postgres user through Postgres's local socket (Ubuntu's default "peer" sign-in), so no password is
// handled: creating and dropping databases needs more than the app's own login usually has.

//
// Restoring a local backup (from 0.14.0) works the same way as on the cloud servers: the dump goes into an empty
// <db>_restoring while the pm2 app keeps using the real one; once that has fully worked the control plane stops the
// app, "swap" renames the real database to <db>_before_restore and the copy into its place, and "cleanup" drops
// what's left once the app is back.

type localDatabaseSpec struct {
	Action string `json:"action"` // clone | drop (staging) | restore | swap | cleanup (restores)
	// Where the database's settings are: a pm2 app's .env, or a deployment's env file (code + component).
	Code      string `json:"code,omitempty"`
	Component string `json:"component,omitempty"`
	Pm2Name   string `json:"pm2Name"`
	Database  string `json:"database"`
	// restore: one of the agent's own dumps of this database (a file name in its backup folder), or an off-site copy.
	File string `json:"file,omitempty"`
	URL  string `json:"url,omitempty"`
	// clone (from 0.18.0): tables whose rows are left out of a light staging copy ("schema.table"); their
	// structure is copied. Only tables no other table points at, so every foreign key still holds.
	ExcludeTableData []string `json:"excludeTableData,omitempty"`
}

// reTableName is "schema.table" as table sizes report it; quoted for pg_dump, so no pattern characters.
var reTableName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}\.[A-Za-z_][A-Za-z0-9_$]{0,62}$`)

// excludeArgs are pg_dump's arguments leaving out the rows of these tables.
func excludeArgs(tables []string) ([]string, error) {
	var args []string
	for _, t := range tables {
		if !reTableName.MatchString(t) {
			return nil, fmt.Errorf("bad table name %q", t)
		}
		schema, table, _ := strings.Cut(t, ".")
		args = append(args, `--exclude-table-data="`+schema+`"."`+table+`"`)
	}
	return args, nil
}

// copyJobs is how many tables pg_dump and pg_restore work on at once: the machine's processors, up to 4, so the
// pm2 app keeps some.
func copyJobs() int {
	n := runtime.NumCPU()
	if n > 4 {
		n = 4
	}
	if n < 1 {
		n = 1
	}
	return n
}

const (
	stagingSuffix   = "_staging"
	restoringSuffix = "_restoring"
	oldSuffix       = "_before_restore"
)

// Only these copies are ever created or dropped next to a client's database.
var droppableSuffixes = []string{stagingSuffix, restoringSuffix, oldSuffix}

func localDatabase(ctx context.Context, s localDatabaseSpec, out io.Writer) error {
	switch s.Action {
	case "clone", "drop", "restore", "swap", "cleanup":
	default:
		return errors.New("bad action")
	}
	if !reDBName.MatchString(s.Database) {
		return errors.New("bad database name")
	}
	for _, suffix := range droppableSuffixes {
		if !reDBName.MatchString(s.Database + suffix) {
			return fmt.Errorf("the database name %s is too long to keep a copy of it alongside", s.Database)
		}
	}
	// On Linux, copies and restores use Postgres's superuser through the local socket. Windows' Postgres (pm2 for
	// Windows apps, and the clients moved from them into containers) has no such sign-in: there the app's own login
	// does it, through Windows' own programs, and only staging copies are made (restores aren't done there yet).
	c, from, err := connFor(ctx, s.Pm2Name, s.Code, s.Component, true)
	if err != nil {
		return err
	}
	if c.windows && s.Action != "clone" && s.Action != "drop" {
		return errors.New("restoring a database on Windows' own Postgres isn't supported yet")
	}
	if c.database != s.Database {
		return fmt.Errorf("%s name database %s, not %s", from, c.database, s.Database)
	}
	if !isThisMachine(c.host) {
		return fmt.Errorf("the database in %s is on %s, not this machine", from, c.host)
	}
	switch s.Action {
	case "drop":
		return dropIfThere(ctx, c, s.Database+stagingSuffix, out)
	case "cleanup":
		if err := dropIfThere(ctx, c, s.Database+restoringSuffix, out); err != nil {
			return err
		}
		return dropIfThere(ctx, c, s.Database+oldSuffix, out)
	case "swap":
		return swapRestored(ctx, c, out)
	case "restore":
		return restoreLocal(ctx, c, s, out)
	}
	target := s.Database + stagingSuffix
	if err := dropIfThere(ctx, c, target, out); err != nil {
		return err
	}
	if err := roomForCopy(ctx, c, out); err != nil {
		return err
	}
	if err := createOwned(ctx, c, target, out); err != nil {
		return err
	}
	exclude, err := excludeArgs(s.ExcludeTableData)
	if err != nil {
		return err
	}
	if len(exclude) > 0 {
		fmt.Fprintf(out, "Light copy: the rows of %s are left out (their tables are copied empty)\n", strings.Join(s.ExcludeTableData, ", "))
	}
	if c.windows {
		return cloneWindows(ctx, c, target, exclude, out)
	}

	pgDump, err := pgTool("pg_dump")
	if err != nil {
		return err
	}
	pgRestore, err := pgTool("pg_restore")
	if err != nil {
		return err
	}
	started := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	stopProgress := copyProgress(cctx, c, target, started, out)
	defer stopProgress()

	// Faster: dump to a folder with several tables at once, then restore with several at once (the indexes, most
	// of the time, are rebuilt side by side). Postgres's home is on its own disk and the postgres user can write it.
	if fi, err := os.Stat(pgHome); err == nil && fi.IsDir() {
		err := cloneParallel(cctx, c, target, pgDump, pgRestore, exclude, out)
		if err != nil {
			_ = dropIfThere(context.Background(), c, target, io.Discard)
			return err
		}
		reportCopied(ctx, c, target, started, out)
		return nil
	}

	fmt.Fprintf(out, "\n==> Copying %s into %s\n", c.database, target)
	dump := exec.CommandContext(cctx, "runuser", append([]string{"-u", "postgres", "--", pgDump, "--port", strconv.Itoa(c.port), "--format=custom"}, append(exclude, c.database)...)...)
	restore := exec.CommandContext(cctx, "runuser", "-u", "postgres", "--", pgRestore, "--port", strconv.Itoa(c.port), "--dbname", target)
	pipe, err := dump.StdoutPipe()
	if err != nil {
		return err
	}
	restore.Stdin = pipe
	var dumpErr, restoreErr strings.Builder
	dump.Stderr = &dumpErr
	restore.Stdout = out
	restore.Stderr = &restoreErr
	dump.WaitDelay = 10 * time.Second
	restore.WaitDelay = 10 * time.Second
	if err := dump.Start(); err != nil {
		return err
	}
	if err := restore.Start(); err != nil {
		_ = dump.Process.Kill()
		_ = dump.Wait()
		return err
	}
	rerr := restore.Wait()
	derr := dump.Wait()
	if derr != nil {
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return fmt.Errorf("pg_dump failed: %v: %s", derr, lastLines(dumpErr.String(), 10))
	}
	if rerr != nil {
		// pg_restore also exits non-zero for errors it carried on past; show them and keep the copy only if none.
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return fmt.Errorf("pg_restore failed: %v: %s", rerr, lastLines(restoreErr.String(), 10))
	}
	reportCopied(ctx, c, target, started, out)
	return nil
}

const pgHome = "/var/lib/postgresql"

// cloneParallel copies the database into target through a directory-format dump in Postgres's home, with several
// jobs each way. The dump folder is deleted afterwards, whatever happened.
func cloneParallel(ctx context.Context, c dbConn, target, pgDump, pgRestore string, exclude []string, out io.Writer) error {
	dir := filepath.Join(pgHome, "deployer-staging-"+c.database)
	_ = os.RemoveAll(dir)
	defer os.RemoveAll(dir)
	jobs := strconv.Itoa(copyJobs())
	port := strconv.Itoa(c.port)

	fmt.Fprintf(out, "\n==> Dumping %s, %s tables at a time (into %s, deleted afterwards)\n", c.database, jobs, dir)
	args := []string{"-u", "postgres", "--", pgDump, "--port", port, "--format=directory", "--jobs=" + jobs, "--compress=1", "--file=" + dir}
	args = append(append(args, exclude...), c.database)
	if msg, err := runQuietly(ctx, "runuser", args...); err != nil {
		return fmt.Errorf("pg_dump failed: %v: %s", err, lastLines(msg, 10))
	}
	if n, size := countFiles(dir); n > 0 {
		fmt.Fprintf(out, "Dumped: %s compressed\n", humanBytes(size))
	}

	fmt.Fprintf(out, "\n==> Restoring into %s, %s at a time\n", target, jobs)
	if msg, err := runQuietly(ctx, "runuser", "-u", "postgres", "--", pgRestore, "--port", port, "--jobs="+jobs, "--dbname", target, dir); err != nil {
		// pg_restore also exits non-zero for errors it carried on past; the copy is kept only if there were none.
		return fmt.Errorf("pg_restore failed: %v: %s", err, lastLines(msg, 10))
	}
	return nil
}

// runQuietly runs a long command and returns what it wrote to its error output.
func runQuietly(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var errOut strings.Builder
	cmd.Stderr = &errOut
	cmd.WaitDelay = 10 * time.Second
	err := cmd.Run()
	if ctx.Err() != nil {
		return errOut.String(), ctx.Err()
	}
	return errOut.String(), err
}

// copyProgress writes how far a copy is every minute, so a long one doesn't look stuck. Stop it with the returned func.
func copyProgress(ctx context.Context, c dbConn, target string, started time.Time, out io.Writer) func() {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-t.C:
				// Asked directly each time (databaseSize keeps its answer for a while).
				s, err := c.admin(ctx, 20*time.Second, "postgres", "SELECT pg_database_size('"+target+"')")
				size, perr := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
				if err == nil && perr == nil && size > 16<<20 {
					fmt.Fprintf(out, "… %s so far: %s is %s\n", time.Since(started).Round(time.Second), target, humanBytes(size))
				} else {
					fmt.Fprintf(out, "… %s so far\n", time.Since(started).Round(time.Second))
				}
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(done) }) }
}

func reportCopied(ctx context.Context, c dbConn, target string, started time.Time, out io.Writer) {
	copied := c
	copied.database = target
	if size, _ := databaseSize(ctx, copied); size != nil {
		fmt.Fprintf(out, "Copied in %s: %s is %s\n", time.Since(started).Round(time.Second), target, humanBytes(*size))
	} else {
		fmt.Fprintf(out, "Copied in %s\n", time.Since(started).Round(time.Second))
	}
}

// cloneWindows makes the staging copy on Windows' Postgres with Windows' pg_dump and pg_restore, as the app's own
// login: the dump goes to a file on C: (so it never crosses into WSL) and is deleted afterwards. Everything in the
// copy is owned by that login, which is what the backend signs in as.
func cloneWindows(ctx context.Context, c dbConn, target string, exclude []string, out io.Writer) error {
	if err := os.MkdirAll(winTmp, 0o755); err != nil {
		return err
	}
	file := c.database + stagingSuffix + ".dump"
	defer os.Remove(filepath.Join(winTmp, file))
	fmt.Fprintf(out, "\n==> Copying %s into %s with Windows' pg_dump and pg_restore (as %s)\n", c.database, target, c.user)
	started := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	stopProgress := copyProgress(cctx, c, target, started, out)
	defer stopProgress()
	dumpArgs := append([]string{"--format=custom", "--no-owner", "--no-acl", "--file=" + winTmpOnWin + "/" + file}, exclude...)
	dump, err := c.pgCommand(cctx, "pg_dump", append(dumpArgs, c.args()...)...)
	if err != nil {
		return err
	}
	if _, err := runCaptured(dump, nil); err != nil {
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return fmt.Errorf("pg_dump failed: %w", err)
	}
	into := c
	into.database = target
	// A dump file (not a pipe) can be restored several tables at a time.
	restoreArgs := []string{"--no-owner", "--no-acl", "--jobs=" + strconv.Itoa(copyJobs())}
	restore, err := c.pgCommand(cctx, "pg_restore", append(append(restoreArgs, into.args()...), winTmpOnWin+"/"+file)...)
	if err != nil {
		return err
	}
	if _, err := runCaptured(restore, out); err != nil {
		// pg_restore also exits non-zero for errors it carried on past; keep the copy only if there were none.
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return fmt.Errorf("pg_restore failed: %w", err)
	}
	reportCopied(ctx, c, target, started, out)
	return nil
}

// admin runs one SQL statement with the rights to create, rename and drop databases: Postgres's superuser through
// the local socket on Linux, or the app's own login on Windows' Postgres.
func (c dbConn) admin(ctx context.Context, timeout time.Duration, database, sql string) (string, error) {
	if c.windows {
		out, err := c.winSQL(ctx, timeout, database, sql)
		if err != nil {
			return "", fmt.Errorf("as %s on Windows' Postgres: %w", c.user, err)
		}
		return out, nil
	}
	return asPostgres(ctx, timeout, c.port, database, sql)
}

// roomForCopy checks the disk Postgres keeps its data on has room for another copy of the database, plus 1 GB
// (on Windows, plus the dump the copy is made from, on the same C: drive).
func roomForCopy(ctx context.Context, c dbConn, out io.Writer) error {
	size, _ := databaseSize(ctx, c)
	dataDir := "/var/lib/postgresql"
	if c.windows {
		dataDir = "/mnt/c"
	} else if _, err := os.Stat(dataDir); err != nil {
		dataDir = "/"
	}
	if free, err := freeBytes(dataDir); err == nil && size != nil {
		need := uint64(*size) + 1<<30
		if c.windows {
			need += uint64(*size)
		} else {
			need += uint64(*size) / 2 // the compressed dump the copy is made from, on the same disk
		}
		if free < need {
			return fmt.Errorf("not enough disk space for the copy: %s free, %s needed", humanBytes(int64(free)), humanBytes(int64(need)))
		}
		fmt.Fprintf(out, "%s is %s; %s free\n", c.database, humanBytes(*size), humanBytes(int64(free)))
	}
	return nil
}

func createOwned(ctx context.Context, c dbConn, name string, out io.Writer) error {
	fmt.Fprintf(out, "Creating %s (owner %s)\n", name, c.user)
	_, err := c.admin(ctx, 30*time.Second, "postgres", "CREATE DATABASE "+quoteIdent(name)+" OWNER "+quoteIdent(c.user))
	return err
}

// restoreLocal restores one of this database's dumps (on this machine, or an off-site copy) into an empty
// <db>_restoring, as the postgres user with everything owned by the app's own login (the dumps carry no owners).
// The real database isn't touched; a copy that didn't restore cleanly is dropped.
func restoreLocal(ctx context.Context, c dbConn, s localDatabaseSpec, out io.Writer) error {
	var src io.Reader
	switch {
	case s.File != "" && s.URL == "":
		if !reDumpFile.MatchString(s.File) {
			return errors.New("bad dump file name")
		}
		path := filepath.Join(localBackupDir, c.key(), s.File)
		f, err := os.Open(path)
		if err != nil {
			return fmt.Errorf("the dump isn't on this machine any more (%s): %w", path, err)
		}
		defer f.Close()
		if info, err := f.Stat(); err == nil {
			fmt.Fprintf(out, "Restoring %s (%s)\n", path, humanBytes(info.Size()))
		}
		src = f
	case s.URL != "" && s.File == "":
		if !reSpacesURL.MatchString(s.URL) {
			return errors.New("restores only come from DigitalOcean Spaces")
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
		if err != nil {
			return errors.New("bad download link")
		}
		res, err := http.DefaultClient.Do(req)
		var uerr *url.Error
		if errors.As(err, &uerr) {
			err = uerr.Err // a pre-signed URL is a credential: keep only the cause
		}
		if err != nil {
			return fmt.Errorf("downloading the backup: %w", err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("downloading the backup: status %d", res.StatusCode)
		}
		if res.ContentLength > 0 {
			fmt.Fprintf(out, "Restoring the off-site copy (%s)\n", humanBytes(res.ContentLength))
		}
		src = res.Body
	default:
		return errors.New("a restore needs either a dump file or a download link")
	}
	body := bufio.NewReaderSize(src, 1<<20)
	if head, err := body.Peek(5); err != nil || string(head) != "PGDMP" {
		return errors.New("the backup isn't a custom-format pg_dump file")
	}

	target := c.database + restoringSuffix
	if err := dropIfThere(ctx, c, target, out); err != nil {
		return err
	}
	if err := roomForCopy(ctx, c, out); err != nil {
		return err
	}
	if err := createOwned(ctx, c, target, out); err != nil {
		return err
	}
	pgRestore, err := pgTool("pg_restore")
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "\n==> Restoring into %s\n", target)
	started := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	cmd := exec.CommandContext(cctx, "runuser", "-u", "postgres", "--", pgRestore, "--port", strconv.Itoa(c.port),
		"--no-owner", "--no-acl", "--role", c.user, "--dbname", target)
	cmd.Stdin = body
	errs := &restoreErrors{out: out}
	cmd.Stdout = out
	cmd.Stderr = errs
	cmd.WaitDelay = 10 * time.Second
	runErr := cmd.Run()
	fail := func(e error) error {
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return e
	}
	switch {
	case ctx.Err() != nil:
		return fail(ctx.Err())
	case len(errs.errs) > 0 && !onlyHarmlessErrors(errs.errs):
		for _, e := range errs.errs {
			if !harmlessError(e) {
				return fail(fmt.Errorf("pg_restore reported %d error(s); first that matters: %s", len(errs.errs), e))
			}
		}
	case runErr != nil && len(errs.errs) == 0:
		return fail(fmt.Errorf("pg_restore failed: %w", runErr))
	case len(errs.errs) > 0:
		fmt.Fprintf(out, "Ignored %d harmless error(s): extensions already installed, or settings this server version doesn't have\n", len(errs.errs))
	}
	fmt.Fprintf(out, "Restored in %s\n", time.Since(started).Round(time.Second))
	return nil
}

// swapRestored puts <db>_restoring in the real database's place; the real one becomes <db>_before_restore (an older
// one left there is dropped first). The control plane has stopped the apps that use it. If the second rename fails
// the first is undone.
func swapRestored(ctx context.Context, c dbConn, out io.Writer) error {
	live, copy, old := c.database, c.database+restoringSuffix, c.database+oldSuffix
	there, err := c.admin(ctx, 30*time.Second, "postgres", "SELECT 1 FROM pg_database WHERE datname = '"+copy+"'")
	if err != nil {
		return err
	}
	if strings.TrimSpace(there) != "1" {
		return fmt.Errorf("%s isn't there, so there's nothing to switch to", copy)
	}
	if err := dropIfThere(ctx, c, old, out); err != nil {
		return err
	}
	for attempt := 1; ; attempt++ {
		terminate(ctx, c, live)
		_, err := c.admin(ctx, time.Minute, "postgres", "ALTER DATABASE "+quoteIdent(live)+" RENAME TO "+quoteIdent(old))
		if err == nil {
			break
		}
		// Something reconnected between closing the connections and renaming: try again a couple of times.
		if attempt >= 3 || !strings.Contains(err.Error(), "being accessed by other users") {
			return fmt.Errorf("renaming %s: %w", live, err)
		}
		time.Sleep(time.Second)
	}
	terminate(ctx, c, copy)
	if _, err := c.admin(ctx, time.Minute, "postgres", "ALTER DATABASE "+quoteIdent(copy)+" RENAME TO "+quoteIdent(live)); err != nil {
		_, _ = c.admin(context.Background(), time.Minute, "postgres", "ALTER DATABASE "+quoteIdent(old)+" RENAME TO "+quoteIdent(live))
		return fmt.Errorf("renaming %s into place (the real database was put back): %w", copy, err)
	}
	fmt.Fprintf(out, "%s is now %s; the previous database is %s until the app is back up\n", copy, live, old)
	return nil
}

func terminate(ctx context.Context, c dbConn, name string) {
	_, _ = c.admin(ctx, 30*time.Second, "postgres", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '"+name+"' AND pid <> pg_backend_pid()")
}

// dropIfThere drops <name>, which must be one of the copies kept next to a database, after closing its connections.
func dropIfThere(ctx context.Context, c dbConn, name string, out io.Writer) error {
	ok := false
	for _, suffix := range droppableSuffixes {
		ok = ok || strings.HasSuffix(name, suffix)
	}
	if !ok || !reDBName.MatchString(name) {
		return errors.New("refusing to drop a database that isn't a staging or restore copy")
	}
	exists, err := c.admin(ctx, 30*time.Second, "postgres", "SELECT 1 FROM pg_database WHERE datname = '"+name+"'")
	if err != nil {
		return err
	}
	if strings.TrimSpace(exists) != "1" {
		return nil
	}
	fmt.Fprintf(out, "Dropping the old %s\n", name)
	terminate(ctx, c, name)
	_, err = c.admin(ctx, 2*time.Minute, "postgres", "DROP DATABASE "+quoteIdent(name))
	return err
}

// asPostgres runs one SQL statement as the postgres user over the local socket and returns its unaligned output.
func asPostgres(ctx context.Context, timeout time.Duration, port int, database, sql string) (string, error) {
	psql, err := pgTool("psql")
	if err != nil {
		return "", err
	}
	b, err := run(ctx, timeout, "runuser", "-u", "postgres", "--", psql, "--port", strconv.Itoa(port), "--dbname", database,
		"--no-psqlrc", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--command", sql)
	if err != nil {
		return "", fmt.Errorf("as the postgres user (Postgres's local sign-in): %w", err)
	}
	return string(b), nil
}

// quoteIdent quotes a name already checked against reDBName / reDBUser.
func quoteIdent(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// ---- table sizes, for choosing what a light staging copy leaves out (from 0.18.0)

type tableSizesSpec struct {
	Pm2Name   string `json:"pm2Name"`
	Code      string `json:"code,omitempty"`
	Component string `json:"component,omitempty"`
	Database  string `json:"database"`
}

// tableSizesSQL lists the biggest tables: name | bytes (with indexes) | rows (estimated) | whether another table
// has a foreign key to it (then its rows can't be left out: the copy's foreign keys would fail).
const tableSizesSQL = `SELECT n.nspname || '.' || c.relname, pg_total_relation_size(c.oid), greatest(c.reltuples, 0)::bigint,
  EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.confrelid = c.oid AND k.conrelid <> c.oid)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY 2 DESC LIMIT 25`

// readTableSizes answers with "schema.table" -> "bytes rows referenced(0/1)".
func readTableSizes(ctx context.Context, s tableSizesSpec) (map[string]string, error) {
	if !reDBName.MatchString(s.Database) {
		return nil, errors.New("bad database name")
	}
	c, from, err := connFor(ctx, s.Pm2Name, s.Code, s.Component, true)
	if err != nil {
		return nil, err
	}
	if c.database != s.Database {
		return nil, fmt.Errorf("%s name database %s, not %s", from, c.database, s.Database)
	}
	if !isThisMachine(c.host) {
		return nil, fmt.Errorf("the database in %s is on %s, not this machine", from, c.host)
	}
	text, err := c.admin(ctx, time.Minute, c.database, tableSizesSQL)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(text), "\n") {
		f := strings.Split(strings.TrimSpace(line), "|")
		if len(f) != 4 || !reTableName.MatchString(f[0]) {
			continue
		}
		ref := "0"
		if f[3] == "t" {
			ref = "1"
		}
		out[f[0]] = f[1] + " " + f[2] + " " + ref
	}
	return out, nil
}

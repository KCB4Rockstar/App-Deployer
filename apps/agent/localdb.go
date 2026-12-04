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
	"strconv"
	"strings"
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
	Database string `json:"database"`
	// restore: one of the agent's own dumps of this database (a file name in its backup folder), or an off-site copy.
	File string `json:"file,omitempty"`
	URL  string `json:"url,omitempty"`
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
	if c.windows {
		return cloneWindows(ctx, c, target, out)
	}

	pgDump, err := pgTool("pg_dump")
	if err != nil {
		return err
	}
	pgRestore, err := pgTool("pg_restore")
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "\n==> Copying %s into %s\n", c.database, target)
	started := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	dump := exec.CommandContext(cctx, "runuser", "-u", "postgres", "--", pgDump, "--port", strconv.Itoa(c.port), "--format=custom", c.database)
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
func cloneWindows(ctx context.Context, c dbConn, target string, out io.Writer) error {
	if err := os.MkdirAll(winTmp, 0o755); err != nil {
		return err
	}
	file := c.database + stagingSuffix + ".dump"
	defer os.Remove(filepath.Join(winTmp, file))
	fmt.Fprintf(out, "\n==> Copying %s into %s with Windows' pg_dump and pg_restore (as %s)\n", c.database, target, c.user)
	started := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	dump, err := c.pgCommand(cctx, "pg_dump", append([]string{"--format=custom", "--no-owner", "--no-acl", "--file=" + winTmpOnWin + "/" + file}, c.args()...)...)
	if err != nil {
		return err
	}
	if _, err := runCaptured(dump, nil); err != nil {
		_ = dropIfThere(context.Background(), c, target, io.Discard)
		return fmt.Errorf("pg_dump failed: %w", err)
	}
	into := c
	into.database = target
	restore, err := c.pgCommand(cctx, "pg_restore", append(append([]string{"--no-owner", "--no-acl"}, into.args()...), winTmpOnWin+"/"+file)...)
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

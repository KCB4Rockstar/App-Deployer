//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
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

type localDatabaseSpec struct {
	Action   string `json:"action"` // clone | drop
	Pm2Name  string `json:"pm2Name"`
	Database string `json:"database"`
}

const stagingSuffix = "_staging"

func localDatabase(ctx context.Context, s localDatabaseSpec, out io.Writer) error {
	if s.Action != "clone" && s.Action != "drop" {
		return errors.New("bad action")
	}
	if !reDBName.MatchString(s.Database) || !reDBName.MatchString(s.Database+stagingSuffix) {
		return errors.New("bad database name")
	}
	p, err := findPm2(ctx, s.Pm2Name)
	if err != nil {
		return err
	}
	env := appEnv(p)
	if env == nil {
		return fmt.Errorf("no readable .env in %s's folder (only vec-* app folders are read)", s.Pm2Name)
	}
	c, ok := connFromEnv(env)
	if !ok {
		return fmt.Errorf("the database settings (DB2_*) in %s's .env aren't complete", s.Pm2Name)
	}
	if c.database != s.Database {
		return fmt.Errorf("%s's .env names database %s, not %s", s.Pm2Name, c.database, s.Database)
	}
	if !isThisMachine(c.host) {
		return fmt.Errorf("%s's database is on %s, not this machine", s.Pm2Name, c.host)
	}
	target := s.Database + stagingSuffix

	if err := dropIfThere(ctx, c.port, target, out); err != nil {
		return err
	}
	if s.Action == "drop" {
		return nil
	}

	// Room for the copy: about the database's size again, plus 1 GB.
	size, _ := databaseSize(ctx, c)
	dataDir := "/var/lib/postgresql"
	if _, err := os.Stat(dataDir); err != nil {
		dataDir = "/"
	}
	if free, err := freeBytes(dataDir); err == nil && size != nil {
		need := uint64(*size) + 1<<30
		if free < need {
			return fmt.Errorf("not enough disk space for the copy: %s free, %s needed", humanBytes(int64(free)), humanBytes(int64(need)))
		}
		fmt.Fprintf(out, "%s is %s; %s free\n", c.database, humanBytes(*size), humanBytes(int64(free)))
	}

	fmt.Fprintf(out, "Creating %s (owner %s)\n", target, c.user)
	if _, err := asPostgres(ctx, 30*time.Second, c.port, "postgres", "CREATE DATABASE "+quoteIdent(target)+" OWNER "+quoteIdent(c.user)); err != nil {
		return err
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
		_ = dropIfThere(context.Background(), c.port, target, io.Discard)
		return fmt.Errorf("pg_dump failed: %v: %s", derr, lastLines(dumpErr.String(), 10))
	}
	if rerr != nil {
		// pg_restore also exits non-zero for errors it carried on past; show them and keep the copy only if none.
		_ = dropIfThere(context.Background(), c.port, target, io.Discard)
		return fmt.Errorf("pg_restore failed: %v: %s", rerr, lastLines(restoreErr.String(), 10))
	}
	if size, _ := databaseSize(ctx, dbConn{host: c.host, port: c.port, user: c.user, password: c.password, database: target, sslmode: c.sslmode}); size != nil {
		fmt.Fprintf(out, "Copied in %s: %s is %s\n", time.Since(started).Round(time.Second), target, humanBytes(*size))
	} else {
		fmt.Fprintf(out, "Copied in %s\n", time.Since(started).Round(time.Second))
	}
	return nil
}

// dropIfThere drops <name> (always a *_staging database here) after closing its connections.
func dropIfThere(ctx context.Context, port int, name string, out io.Writer) error {
	if !strings.HasSuffix(name, stagingSuffix) || !reDBName.MatchString(name) {
		return errors.New("refusing to drop a database that isn't a staging copy")
	}
	exists, err := asPostgres(ctx, 30*time.Second, port, "postgres", "SELECT 1 FROM pg_database WHERE datname = '"+name+"'")
	if err != nil {
		return err
	}
	if strings.TrimSpace(exists) != "1" {
		return nil
	}
	fmt.Fprintf(out, "Dropping the old %s\n", name)
	_, _ = asPostgres(ctx, 30*time.Second, port, "postgres", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '"+name+"' AND pid <> pg_backend_pid()")
	_, err = asPostgres(ctx, 2*time.Minute, port, "postgres", "DROP DATABASE "+quoteIdent(name))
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

//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// A database made on a local machine's Postgres for a database move (from 0.21.0): a client whose database moves
// onto the machine it runs on gets its own login and an empty database here, made as the postgres user through the
// local socket. The dump is then restored into it with restoreDatabase (pg_restore in a container on the host's
// network, logging in as the new user).
//
// Both are marked (a comment on the database and on the login) as being filled until the move commits them, and
// only marked ones can be dropped, so a failed move can clean up after itself but this can never remove a database
// or login that was there before, or one the move has finished with.

const (
	fillingComment = "app-deployer: being filled by a database move"
	movedComment   = "app-deployer: moved here by a database move"
)

// The dashboard generates the password (base64url), so it never needs quoting beyond the SQL literal.
var reDBPassword = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

type moveDatabaseSpec struct {
	Action   string `json:"action"` // create | commit | drop
	Database string `json:"database"`
	Username string `json:"username"`
	Password string `json:"password,omitempty"` // create only
	Port     int    `json:"port"`
}

func (s moveDatabaseSpec) validate() error {
	switch {
	case s.Action != "create" && s.Action != "commit" && s.Action != "drop":
		return errors.New("bad action")
	case !reDBName.MatchString(s.Database), !reDBName.MatchString(s.Username):
		return errors.New("bad database or user name")
	case s.Port < 1, s.Port > 65535:
		return errors.New("bad port")
	case s.Action == "create" && !reDBPassword.MatchString(s.Password):
		return errors.New("bad password")
	}
	return nil
}

// pgAdmin runs SQL as the postgres user over the local socket, the statements read from stdin so nothing (such as
// a password) is on a command line. Returns psql's unaligned output.
func pgAdmin(ctx context.Context, port int, database, sql string) (string, error) {
	psql, err := pgTool("psql")
	if err != nil {
		return "", err
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, "runuser", "-u", "postgres", "--", psql, "--port", strconv.Itoa(port), "--dbname", database,
		"--no-psqlrc", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--file", "-")
	cmd.Stdin = strings.NewReader(sql)
	cmd.WaitDelay = 5 * time.Second
	var stderr strings.Builder
	cmd.Stderr = &stderr
	b, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("as the postgres user (Postgres's local sign-in) on port %d: %v: %s", port, err, strings.TrimSpace(lastLines(stderr.String(), 5)))
	}
	return strings.TrimSpace(string(b)), nil
}

func moveDatabase(ctx context.Context, s moveDatabaseSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	if !hostNet() {
		return errors.New("databases are only moved onto local machines (whose containers share the machine's network)")
	}
	if _, err := pgTool("psql"); err != nil {
		return fmt.Errorf("Postgres isn't installed on this machine: %w", err)
	}
	db, user := quoteIdent(s.Database), quoteIdent(s.Username)
	// The comment on the database and on the login, or "-" when there's no such database or login.
	marks := func() (dbMark, roleMark string, err error) {
		dbMark, err = pgAdmin(ctx, s.Port, "postgres",
			"SELECT coalesce((SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '"+s.Database+"'), '-')")
		if err != nil {
			return
		}
		roleMark, err = pgAdmin(ctx, s.Port, "postgres",
			"SELECT coalesce((SELECT coalesce(shobj_description(oid, 'pg_authid'), '') FROM pg_roles WHERE rolname = '"+s.Username+"'), '-')")
		return
	}
	dbMark, roleMark, err := marks()
	if err != nil {
		return err
	}

	switch s.Action {
	case "create":
		if dbMark != "-" {
			return fmt.Errorf("a database named %s is already on this machine's Postgres (port %d); it may be kept from an earlier move. Drop or rename it first", s.Database, s.Port)
		}
		if roleMark != "-" {
			return fmt.Errorf("a login named %s is already on this machine's Postgres (port %d); it may be kept from an earlier move. Drop or rename it first", s.Username, s.Port)
		}
		fmt.Fprintf(out, "Creating login %s and database %s on this machine's Postgres (port %d)\n", s.Username, s.Database, s.Port)
		if _, err := pgAdmin(ctx, s.Port, "postgres", strings.Join([]string{
			"CREATE ROLE " + user + " WITH LOGIN PASSWORD '" + s.Password + "' CONNECTION LIMIT 20;",
			"COMMENT ON ROLE " + user + " IS '" + fillingComment + "';",
		}, "\n")); err != nil {
			return err
		}
		// CREATE DATABASE can't run inside the same transaction-like script as other statements on older versions,
		// so each step is its own call.
		steps := []string{
			"CREATE DATABASE " + db + " OWNER " + user,
			"COMMENT ON DATABASE " + db + " IS '" + fillingComment + "'",
			"REVOKE ALL ON DATABASE " + db + " FROM PUBLIC",
			"GRANT CONNECT, TEMPORARY ON DATABASE " + db + " TO " + user,
		}
		for _, sql := range steps {
			if _, err := pgAdmin(ctx, s.Port, "postgres", sql); err != nil {
				dropFilling(s, out)
				return err
			}
		}
		// The backend's migrations need these, and only a superuser can add them.
		if _, err := pgAdmin(ctx, s.Port, s.Database, `CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS pg_trgm;`); err != nil {
			dropFilling(s, out)
			return fmt.Errorf("adding the uuid-ossp and pg_trgm extensions (is postgresql-contrib installed?): %w", err)
		}
		fmt.Fprintln(out, "Created, empty, with the uuid-ossp and pg_trgm extensions")
		return nil

	case "commit":
		if dbMark != fillingComment || roleMark != fillingComment {
			return fmt.Errorf("%s isn't a database a move is filling on this machine", s.Database)
		}
		if _, err := pgAdmin(ctx, s.Port, "postgres", "COMMENT ON DATABASE "+db+" IS '"+movedComment+"'"); err != nil {
			return err
		}
		if _, err := pgAdmin(ctx, s.Port, "postgres", "COMMENT ON ROLE "+user+" IS '"+movedComment+"'"); err != nil {
			return err
		}
		fmt.Fprintf(out, "%s is in use from now on\n", s.Database)
		return nil
	}

	// drop: only what a move made and hasn't finished with.
	if (dbMark != "-" && dbMark != fillingComment) || (roleMark != "-" && roleMark != fillingComment) {
		return fmt.Errorf("refusing to drop %s: it isn't a database a move is filling", s.Database)
	}
	dropFilling(s, out)
	return nil
}

// dropFilling drops the database and login a move made, if they're still marked as being filled.
func dropFilling(s moveDatabaseSpec, out io.Writer) {
	ctx := context.Background()
	mark, _ := pgAdmin(ctx, s.Port, "postgres", "SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '"+s.Database+"'")
	if mark == fillingComment {
		_, _ = pgAdmin(ctx, s.Port, "postgres", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '"+s.Database+"' AND pid <> pg_backend_pid()")
		if _, err := pgAdmin(ctx, s.Port, "postgres", "DROP DATABASE "+quoteIdent(s.Database)); err != nil {
			fmt.Fprintf(out, "Couldn't drop %s: %v\n", s.Database, err)
		} else {
			fmt.Fprintf(out, "Dropped database %s\n", s.Database)
		}
	}
	mark, _ = pgAdmin(ctx, s.Port, "postgres", "SELECT coalesce(shobj_description(oid, 'pg_authid'), '') FROM pg_roles WHERE rolname = '"+s.Username+"'")
	if mark == fillingComment {
		if _, err := pgAdmin(ctx, s.Port, "postgres", "DROP ROLE "+quoteIdent(s.Username)); err != nil {
			fmt.Fprintf(out, "Couldn't drop login %s: %v\n", s.Username, err)
		} else {
			fmt.Fprintf(out, "Dropped login %s\n", s.Username)
		}
	}
}

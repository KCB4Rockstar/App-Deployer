//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Database restores. The dump is streamed from the backup bucket (a pre-signed GET URL the control plane hands over)
// straight into pg_restore in a throwaway postgres container, so like backups nothing lands on the server's disk.
// The control plane always points this at an empty copy of the database and swaps it in only if this succeeds.

type restoreSpec struct {
	Code     string `json:"code"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Database string `json:"database"`
	Username string `json:"username"`
	Password string `json:"password"`
	SSL      bool   `json:"ssl"`
	URL      string `json:"url"`
}

func (s restoreSpec) validate() error {
	switch {
	case !reCode.MatchString(s.Code):
		return errors.New("bad code")
	case !reDBHost.MatchString(s.Host), s.Port < 1, s.Port > 65535:
		return errors.New("bad database host")
	case !reDBName.MatchString(s.Database), !reDBUser.MatchString(s.Username):
		return errors.New("bad database or user name")
	case !reSpacesURL.MatchString(s.URL):
		return errors.New("restores only come from DigitalOcean Spaces")
	}
	return nil
}

// restoreErrors copies pg_restore's stderr to the task log and keeps its error lines.
type restoreErrors struct {
	out  io.Writer
	mu   sync.Mutex
	buf  bytes.Buffer
	errs []string
}

func (r *restoreErrors) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf.Write(p)
	for {
		line, err := r.buf.ReadString('\n')
		if err != nil {
			r.buf.WriteString(line) // incomplete line: wait for the rest
			break
		}
		fmt.Fprint(r.out, line)
		if strings.HasPrefix(line, "pg_restore: error:") {
			r.errs = append(r.errs, strings.TrimSpace(line))
		}
	}
	return len(p), nil
}

// harmlessError reports the two kinds of pg_restore error that don't affect the data:
//   - the database's owner can't comment on or replace extensions the admin user already installed;
//   - the newest pg_restore sets session settings (like transaction_timeout) that older servers don't have.
//
// Anything else is a real failure.
func harmlessError(e string) bool {
	return strings.Contains(e, "extension") || strings.Contains(e, "unrecognized configuration parameter")
}

func onlyHarmlessErrors(errs []string) bool {
	for _, e := range errs {
		if !harmlessError(e) {
			return false
		}
	}
	return true
}

func restoreDatabase(ctx context.Context, s restoreSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	// The newest pg_restore reads dumps from any older pg_dump and restores into any server from 9.2 on.
	image := "postgres:alpine"
	fmt.Fprintf(out, "Restoring into database %s on %s with the latest pg_restore\n", s.Database, s.Host)
	if err := docker(ctx, out, "pull", "-q", image); err != nil {
		return fmt.Errorf("pulling %s: %w", image, err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		return errors.New("bad download link")
	}
	res, err := http.DefaultClient.Do(req)
	// net/http errors quote the URL, and a pre-signed URL is a credential: keep only the cause.
	var uerr *url.Error
	if errors.As(err, &uerr) {
		err = uerr.Err
	}
	if err != nil {
		return fmt.Errorf("downloading the backup: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
		return fmt.Errorf("downloading the backup: status %d: %s", res.StatusCode, bytes.TrimSpace(body))
	}
	if res.ContentLength > 0 {
		fmt.Fprintf(out, "Backup size: %.1f MB\n", float64(res.ContentLength)/1e6)
	}
	body := bufio.NewReaderSize(res.Body, 1<<20)
	if head, err := body.Peek(5); err != nil || string(head) != "PGDMP" {
		return errors.New("the backup isn't a custom-format pg_dump file")
	}

	name := fmt.Sprintf("vec-%s-restore", s.Code)
	_ = docker(ctx, io.Discard, "rm", "-f", name)
	sslmode := "disable"
	if s.SSL {
		sslmode = "require"
	}
	args := []string{"run", "-i", "--rm", "--name", name, "--log-driver", "none"}
	// On a local machine the container shares its network, so it reaches the machine's own Postgres on localhost
	// (a database moved onto the machine) as well as a cluster.
	if hostNet() {
		args = append(args, networkArgs()...)
	}
	args = append(args, "-e", "PGPASSWORD", "-e", "PGSSLMODE", image,
		"pg_restore", "--no-owner", "--no-acl",
		"--host", s.Host, "--port", fmt.Sprint(s.Port), "--username", s.Username, "--dbname", s.Database)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	// The password reaches the container through the environment, never the command line.
	cmd.Env = append(os.Environ(), "PGPASSWORD="+s.Password, "PGSSLMODE="+sslmode)
	cmd.Stdin = body
	errs := &restoreErrors{out: out}
	cmd.Stdout = out
	cmd.Stderr = errs

	fmt.Fprintln(out, "\n==> Streaming the backup into pg_restore")
	started := time.Now()
	runErr := cmd.Run()
	if ctx.Err() != nil {
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		return ctx.Err()
	}
	switch {
	case len(errs.errs) > 0 && !onlyHarmlessErrors(errs.errs):
		for _, e := range errs.errs {
			if !harmlessError(e) {
				return fmt.Errorf("pg_restore reported %d error(s); first that matters: %s", len(errs.errs), e)
			}
		}
	case runErr != nil && len(errs.errs) == 0:
		return fmt.Errorf("pg_restore failed: %w", runErr)
	case len(errs.errs) > 0:
		fmt.Fprintf(out, "Ignored %d harmless error(s): extensions already installed, or settings this server version doesn't have\n", len(errs.errs))
	}
	fmt.Fprintf(out, "\nDone in %s\n", time.Since(started).Round(time.Second))
	return nil
}

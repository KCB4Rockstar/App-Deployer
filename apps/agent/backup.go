//go:build linux

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Database backups. pg_dump runs in a throwaway postgres container and its output is uploaded to the backup bucket
// as it's produced, one part at a time, to pre-signed URLs the control plane hands over. Nothing touches the disk
// (the container's log driver is off, so docker doesn't keep the dump either) and the bucket's keys stay with the
// control plane.

type backupSpec struct {
	Code     string   `json:"code"`
	Host     string   `json:"host"`
	Port     int      `json:"port"`
	Database string   `json:"database"`
	Username string   `json:"username"`
	Password string   `json:"password"`
	SSL      bool     `json:"ssl"`
	PartSize int      `json:"partSize"`
	PartURLs []string `json:"partUrls"`
	// From 0.18.0: tables whose rows are left out ("schema.table"), for a light staging copy. Never for a real backup.
	ExcludeTableData []string `json:"excludeTableData,omitempty"`
}

var (
	reDBHost    = regexp.MustCompile(`^[A-Za-z0-9.-]+$`)
	reDBName    = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
	reDBUser    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`) // hyphens too (DigitalOcean allows them); never first, so never an option
	reSpacesURL = regexp.MustCompile(`^https://[a-z0-9.-]+\.digitaloceanspaces\.com/`)
)

func (s backupSpec) validate() error {
	switch {
	case !reCode.MatchString(s.Code):
		return errors.New("bad code")
	case !reDBHost.MatchString(s.Host), s.Port < 1, s.Port > 65535:
		return errors.New("bad database host")
	case !reDBName.MatchString(s.Database), !reDBUser.MatchString(s.Username):
		return errors.New("bad database or user name")
	case s.PartSize < 5<<20, s.PartSize > 512<<20:
		return errors.New("bad part size")
	case len(s.PartURLs) == 0, len(s.PartURLs) > 2000:
		return errors.New("bad part list")
	}
	for _, u := range s.PartURLs {
		if !reSpacesURL.MatchString(u) {
			return errors.New("backups only go to DigitalOcean Spaces")
		}
	}
	return nil
}

func backupDatabase(ctx context.Context, s backupSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	// The newest pg_dump can dump any server from 9.2 on, so the latest image works whatever version the database runs.
	image := "postgres:alpine"
	fmt.Fprintf(out, "Backing up database %s on %s with the latest pg_dump\n", s.Database, s.Host)
	if err := docker(ctx, out, "pull", "-q", image); err != nil {
		return fmt.Errorf("pulling %s: %w", image, err)
	}

	name := fmt.Sprintf("deployer-%s-backup", s.Code)
	_ = docker(ctx, io.Discard, "rm", "-f", name)
	sslmode := "disable"
	if s.SSL {
		sslmode = "require"
	}
	exclude, err := excludeArgs(s.ExcludeTableData)
	if err != nil {
		return err
	}
	if len(exclude) > 0 {
		fmt.Fprintf(out, "Light copy for staging: the rows of %s are left out\n", strings.Join(s.ExcludeTableData, ", "))
	}
	args := []string{"run", "--rm", "--name", name, "--log-driver", "none", "-e", "PGPASSWORD", "-e", "PGSSLMODE", image,
		"pg_dump", "--format=custom", "--no-owner", "--no-acl"}
	args = append(append(args, exclude...), "--host", s.Host, "--port", fmt.Sprint(s.Port), "--username", s.Username, "--dbname", s.Database)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	// The password reaches the container through the environment, never the command line.
	cmd.Env = append(os.Environ(), "PGPASSWORD="+s.Password, "PGSSLMODE="+sslmode)
	cmd.Stderr = out
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("starting pg_dump: %w", err)
	}
	stop := func() {
		_ = cmd.Process.Kill()
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		_ = cmd.Wait()
	}

	fmt.Fprintf(out, "\n==> Streaming the dump to the backup bucket in %d MB parts\n", s.PartSize>>20)
	buf := make([]byte, s.PartSize)
	var total int64
	parts := 0
	started := time.Now()
	for {
		n, rerr := io.ReadFull(stdout, buf)
		if n > 0 {
			if parts == 0 && !bytes.HasPrefix(buf[:n], []byte("PGDMP")) {
				stop()
				return errors.New("pg_dump didn't produce a custom-format dump")
			}
			if parts >= len(s.PartURLs) {
				stop()
				return fmt.Errorf("the dump is bigger than %d MB; ask for more parts", len(s.PartURLs)*s.PartSize>>20)
			}
			if err := uploadPart(ctx, s.PartURLs[parts], buf[:n]); err != nil {
				stop()
				return fmt.Errorf("uploading part %d: %w", parts+1, err)
			}
			parts++
			total += int64(n)
			fmt.Fprintf(out, "Part %d uploaded (%.1f MB so far)\n", parts, float64(total)/1e6)
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			break
		}
		if rerr != nil {
			stop()
			return fmt.Errorf("reading pg_dump output: %w", rerr)
		}
	}
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("pg_dump failed: %w", err)
	}
	if total == 0 {
		return errors.New("pg_dump produced nothing")
	}
	fmt.Fprintf(out, "\nDone: %.1f MB in %d parts, %s\n", float64(total)/1e6, parts, time.Since(started).Round(time.Second))
	return nil
}

// uploadPart PUTs one part to its pre-signed URL, trying a few times.
func uploadPart(ctx context.Context, target string, data []byte) error {
	var last error
	for attempt := 1; attempt <= 3; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.ContentLength = int64(len(data))
		client := &http.Client{Timeout: 10 * time.Minute}
		res, err := client.Do(req)
		// net/http errors quote the URL, and a pre-signed URL is a credential: keep only the cause.
		var uerr *url.Error
		if errors.As(err, &uerr) {
			err = uerr.Err
		}
		if err == nil {
			body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
			res.Body.Close()
			if res.StatusCode == http.StatusOK {
				return nil
			}
			err = fmt.Errorf("status %d: %s", res.StatusCode, bytes.TrimSpace(body))
		}
		last = err
		if ctx.Err() != nil {
			return ctx.Err()
		}
		time.Sleep(time.Duration(attempt) * 2 * time.Second)
	}
	return last
}

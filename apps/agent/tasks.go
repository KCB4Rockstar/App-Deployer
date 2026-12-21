//go:build linux

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Long-running commands (setup steps, self-update) run outside the connection, so a dropped WebSocket doesn't kill
// an apt install halfway. Their output and result go to whichever connection is live at the time.

// A task's output and result wait for a connection when there is none (sendqueue.go).
func (CommandOutput) waitsForConnection() {}
func (CommandResult) waitsForConnection() {}
func (r CommandResult) resultID() string  { return r.ID }

// busy allows one long-running command at a time.
var busy atomic.Bool

// outputStream batches a command's output into commandOutput messages: at most every 500 ms or 16 KB.
type outputStream struct {
	id   string
	mu   sync.Mutex
	buf  []byte
	done chan struct{}
}

func newOutputStream(id string) *outputStream {
	o := &outputStream{id: id, done: make(chan struct{})}
	go func() {
		t := time.NewTicker(500 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				o.flush()
			case <-o.done:
				return
			}
		}
	}()
	return o
}

func (o *outputStream) Write(p []byte) (int, error) {
	o.mu.Lock()
	o.buf = append(o.buf, p...)
	full := len(o.buf) >= 16<<10
	o.mu.Unlock()
	if full {
		o.flush()
	}
	return len(p), nil
}

func (o *outputStream) flush() {
	o.mu.Lock()
	chunk := string(o.buf)
	o.buf = nil
	o.mu.Unlock()
	if chunk != "" {
		sendLive(CommandOutput{Type: "commandOutput", ID: o.id, Chunk: chunk})
	}
}

func (o *outputStream) close() {
	close(o.done)
	o.flush()
}

func result(id string, err error) CommandResult {
	if err == nil {
		return CommandResult{Type: "commandResult", ID: id, OK: true}
	}
	msg := err.Error()
	return CommandResult{Type: "commandResult", ID: id, OK: false, Error: &msg}
}

// startTask runs fn in the background unless another task is running. onDone runs after the result is sent.
func startTask(id string, log *slog.Logger, fn func(out io.Writer) error, onDone func(err error)) {
	startDataTask(id, log, func(out io.Writer) (map[string]string, error) { return nil, fn(out) }, onDone)
}

// startDataTask is startTask for a command that hands values back in its result.
func startDataTask(id string, log *slog.Logger, fn func(out io.Writer) (map[string]string, error), onDone func(err error)) {
	if !busy.CompareAndSwap(false, true) {
		sendLive(result(id, errors.New("another task is already running on this server")))
		return
	}
	go func() {
		defer busy.Store(false)
		out := newOutputStream(id)
		data, err := fn(out)
		out.close()
		if err != nil {
			log.Warn("task failed", "id", id, "err", err)
		}
		// Free up before reporting: the control plane often sends the next command the moment it hears back.
		busy.Store(false)
		r := result(id, err)
		if err == nil {
			r.Data = data
		}
		sendTaskResult(r)
		if onDone != nil {
			onDone(err)
		}
	}()
}

// ---- self-update

// selfUpdate downloads this agent's binary from its own control plane, checks it against the expected hash and
// version, and swaps it in. The caller then exits; systemd restarts the agent on the new binary.
func selfUpdate(ctx context.Context, cfg config, version, wantSha string, out io.Writer) error {
	current := agentVersion()
	if version == "" || len(wantSha) != 64 {
		return errors.New("update needs a version and a sha256")
	}
	base := strings.TrimSuffix(cfg.URL, "/agent/ws")
	base = "http" + strings.TrimPrefix(base, "ws") // wss:// -> https://, ws:// -> http://
	url := base + "/agent/download/" + runtime.GOARCH
	fmt.Fprintf(out, "Downloading %s\n", url)

	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	tmp := exe + ".new"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		if errors.Is(err, os.ErrPermission) || strings.Contains(err.Error(), "read-only") {
			return fmt.Errorf("can't write next to %s (%w). Re-run the install command once so the agent's service allows updates", exe, err)
		}
		return err
	}
	h := sha256.New()
	n, err := download(ctx, url, io.MultiWriter(f, h), 128<<20, out)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(got, wantSha) {
		os.Remove(tmp)
		return fmt.Errorf("downloaded binary doesn't match: sha256 %s, expected %s", got, wantSha)
	}
	fmt.Fprintf(out, "Downloaded %d bytes, sha256 matches\n", n)

	vc := exec.CommandContext(ctx, tmp, "version")
	vc.WaitDelay = 10 * time.Second
	v, err := vc.Output()
	if err != nil {
		os.Remove(tmp)
		return fmt.Errorf("new binary doesn't run: %w", err)
	}
	if strings.TrimSpace(string(v)) != version {
		os.Remove(tmp)
		return fmt.Errorf("new binary reports version %q, expected %q", strings.TrimSpace(string(v)), version)
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Remove(tmp)
		return err
	}
	fmt.Fprintf(out, "Installed %s (was %s). Restarting.\n", version, current)
	return nil
}

func agentVersion() string { return version }

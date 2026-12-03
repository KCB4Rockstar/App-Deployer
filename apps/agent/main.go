//go:build linux

// vec-agent runs on each server. It dials out to the VEC Deploy control plane over one WebSocket, reports host
// stats and what the server runs, and executes only the typed commands in protocol.go. It never accepts shell
// commands from the network and never listens on a port.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

var version = "dev"

const configPath = "/etc/vec-agent/config.json"

type config struct {
	URL   string `json:"url"`   // wss://…/agent/ws
	Token string `json:"token"` // vecagt_…
}

func loadConfig() (config, error) {
	var c config
	b, err := os.ReadFile(configPath)
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, fmt.Errorf("%s: %w", configPath, err)
	}
	if c.URL == "" || c.Token == "" {
		return c, fmt.Errorf("%s needs url and token", configPath)
	}
	return c, nil
}

func main() {
	cmd := "run"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	switch cmd {
	case "run":
		runAgent()
	case "version":
		fmt.Println(version)
	case "inventory":
		// Prints what would be reported, for checking on a server without the control plane.
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		ctx := context.Background()
		_ = enc.Encode(map[string]any{"facts": collectFacts(ctx), "heartbeat": collectHeartbeat(), "inventory": collectInventory(ctx)})
	case "uninstall":
		uninstall()
	default:
		fmt.Fprintf(os.Stderr, "usage: vec-agent [run|version|inventory|uninstall]\n")
		os.Exit(2)
	}
}

func uninstall() {
	if os.Geteuid() != 0 {
		fmt.Fprintln(os.Stderr, "run as root: sudo vec-agent uninstall")
		os.Exit(1)
	}
	_ = exec.Command("systemctl", "disable", "--now", "vec-agent").Run()
	_ = os.Remove("/etc/systemd/system/vec-agent.service")
	_ = exec.Command("systemctl", "daemon-reload").Run()
	_ = os.RemoveAll("/etc/vec-agent")
	_ = os.Remove("/usr/local/bin/vec-agent")
	fmt.Println("vec-agent removed")
}

func runAgent() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	cfg, err := loadConfig()
	if err != nil {
		log.Error("cannot start", "err", err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	backoff := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := session(ctx, cfg, log)
		liveSend.Store(nil)
		if ctx.Err() != nil {
			break
		}
		var ce websocket.CloseError
		if errors.As(err, &ce) && ce.Code == 4000 {
			log.Info("replaced by a newer connection")
		} else {
			log.Warn("disconnected", "err", err)
		}
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		// Jitter so a control-plane restart doesn't get every agent reconnecting in the same instant.
		wait := backoff + time.Duration(rand.Int64N(int64(backoff)))
		select {
		case <-time.After(wait):
		case <-ctx.Done():
		}
		backoff = min(backoff*2, time.Minute)
	}
	log.Info("stopped")
}

// session holds one connection until it drops.
func session(ctx context.Context, cfg config, log *slog.Logger) error {
	dialCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	conn, res, err := websocket.Dial(dialCtx, cfg.URL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + cfg.Token}},
	})
	if err != nil {
		if res != nil && res.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("token rejected (rotated or server removed): %w", err)
		}
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(1 << 20)
	log.Info("connected", "url", cfg.URL)

	var mu sync.Mutex // coder/websocket allows one concurrent writer
	send := func(v any) error {
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		wctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		return conn.Write(wctx, websocket.MessageText, b)
	}

	liveSend.Store(&send)

	if err := send(Hello{Type: "hello", Protocol: protocolVersion, AgentVersion: version, Facts: collectFacts(ctx)}); err != nil {
		return err
	}

	sessCtx, cancelSess := context.WithCancel(ctx)
	defer cancelSess()
	refresh := make(chan string, 4) // command ids asking for an inventory now
	welcomed := make(chan serverMessage, 1)
	readErr := make(chan error, 1)

	go func() {
		for {
			_, b, err := conn.Read(sessCtx)
			if err != nil {
				readErr <- err
				return
			}
			var m serverMessage
			if json.Unmarshal(b, &m) != nil {
				continue
			}
			switch m.Type {
			case "welcome":
				select {
				case welcomed <- m:
				default:
				}
			case "command":
				handleCommand(ctx, cfg, log, m, refresh)
			}
		}
	}()

	var w serverMessage
	select {
	case w = <-welcomed:
	case err := <-readErr:
		return err
	case <-time.After(15 * time.Second):
		return errors.New("no welcome from control plane")
	}
	hbEvery := time.Duration(max(w.HeartbeatSeconds, 5)) * time.Second
	invEvery := time.Duration(max(w.InventorySeconds, 30)) * time.Second
	log.Info("registered", "server", w.ServerID)

	_ = send(collectHeartbeat())
	_ = send(collectInventory(sessCtx))
	hb := time.NewTicker(hbEvery)
	inv := time.NewTicker(invEvery)
	defer hb.Stop()
	defer inv.Stop()

	for {
		select {
		case <-ctx.Done():
			conn.Close(websocket.StatusNormalClosure, "agent stopping")
			return ctx.Err()
		case err := <-readErr:
			return err
		case <-hb.C:
			if err := send(collectHeartbeat()); err != nil {
				return err
			}
		case <-inv.C:
			if err := send(collectInventory(sessCtx)); err != nil {
				return err
			}
		case id := <-refresh:
			if err := send(collectInventory(sessCtx)); err != nil {
				return err
			}
			_ = send(CommandResult{Type: "commandResult", ID: id, OK: true})
			inv.Reset(invEvery)
		}
	}
}

// handleCommand runs one of the typed commands. Anything else is refused.
func handleCommand(ctx context.Context, cfg config, log *slog.Logger, m serverMessage, refresh chan<- string) {
	switch m.Name {
	case "refreshInventory":
		refresh <- m.ID
	case "runSetup":
		log.Info("running setup", "steps", m.Args.Steps)
		startTask(m.ID, log, func(out io.Writer) error { return runSetup(ctx, m.Args.Steps, out) }, func(error) {
			// Report the new state straight away rather than at the next inventory.
			sendLive(collectInventory(ctx))
		})
	case "updateAgent":
		log.Info("updating agent", "to", m.Args.Version)
		startTask(m.ID, log, func(out io.Writer) error {
			return selfUpdate(ctx, cfg, m.Args.Version, m.Args.Sha256, out)
		}, func(err error) {
			if err == nil {
				// Give the result a moment to leave, then exit; systemd starts the new binary.
				time.Sleep(time.Second)
				log.Info("restarting on the new version", "version", m.Args.Version)
				os.Exit(0)
			}
		})
	case "deploy", "componentAction", "removeDeployment", "backupDatabase", "restoreDatabase", "packLegacyFiles", "unpackFiles":
		fn, err := deployCommand(ctx, m)
		if err != nil {
			sendLive(result(m.ID, err))
			return
		}
		log.Info("running", "command", m.Name)
		startTask(m.ID, log, fn, func(error) { sendLive(collectInventory(ctx)) })
	case "readLegacyEnv":
		// Only reads one small file, so it doesn't take the task slot.
		go func() {
			if m.Args.ReadLegacyEnv == nil {
				sendLive(result(m.ID, errors.New("readLegacyEnv without its arguments")))
				return
			}
			env, err := readLegacyEnv(ctx, *m.Args.ReadLegacyEnv)
			r := result(m.ID, err)
			r.Data = env
			sendLive(r)
		}()
	case "readErrorLogs":
		// Reads only, and quickly, so it doesn't take the task slot either.
		go func() {
			if m.Args.ReadErrorLogs == nil {
				sendLive(result(m.ID, errors.New("readErrorLogs without its arguments")))
				return
			}
			data, err := readErrorLogs(ctx, *m.Args.ReadErrorLogs)
			r := result(m.ID, err)
			r.Data = data
			sendLive(r)
		}()
	case "listImages":
		// Reads only, for the cleanup report.
		go func() {
			data, err := listImages(ctx)
			r := result(m.ID, err)
			r.Data = data
			sendLive(r)
		}()
	case "pm2Action":
		if m.Args.Pm2Action == nil {
			sendLive(result(m.ID, errors.New("pm2Action without its arguments")))
			return
		}
		a := *m.Args.Pm2Action
		log.Info("pm2", "action", a.Action, "app", a.Pm2Name)
		startTask(m.ID, log, func(out io.Writer) error { return pm2Action(ctx, a, out) }, func(error) { sendLive(collectInventory(ctx)) })
	default:
		sendLive(result(m.ID, fmt.Errorf("unknown command %s", m.Name)))
	}
}

// deployCommand picks the function for a deployment command, refusing one whose spec is missing.
func deployCommand(ctx context.Context, m serverMessage) (func(io.Writer) error, error) {
	switch {
	case m.Name == "deploy" && m.Args.Deploy != nil:
		s := *m.Args.Deploy
		return func(out io.Writer) error { return deploy(ctx, s, out) }, nil
	case m.Name == "componentAction" && m.Args.ComponentAction != nil:
		a := *m.Args.ComponentAction
		return func(out io.Writer) error { return doComponentAction(ctx, a, out) }, nil
	case m.Name == "removeDeployment" && m.Args.RemoveDeployment != nil:
		r := *m.Args.RemoveDeployment
		return func(out io.Writer) error { return removeDeploymentFiles(ctx, r, out) }, nil
	case m.Name == "backupDatabase" && m.Args.BackupDatabase != nil:
		b := *m.Args.BackupDatabase
		return func(out io.Writer) error { return backupDatabase(ctx, b, out) }, nil
	case m.Name == "restoreDatabase" && m.Args.RestoreDatabase != nil:
		r := *m.Args.RestoreDatabase
		return func(out io.Writer) error { return restoreDatabase(ctx, r, out) }, nil
	case m.Name == "packLegacyFiles" && m.Args.PackLegacyFiles != nil:
		p := *m.Args.PackLegacyFiles
		return func(out io.Writer) error { return packLegacyFiles(ctx, p, out) }, nil
	case m.Name == "unpackFiles" && m.Args.UnpackFiles != nil:
		u := *m.Args.UnpackFiles
		return func(out io.Writer) error { return unpackFiles(ctx, u, out) }, nil
	}
	return nil, fmt.Errorf("%s without its arguments", m.Name)
}

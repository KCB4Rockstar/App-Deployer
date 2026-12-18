//go:build linux

// deployer-agent runs on each server. It dials out to the App Deployer control plane over one WebSocket, reports host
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
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

var version = "dev"

// lastBeat is when the connected session last got through its loop (unix seconds; 0 while not connected). If it
// stops moving, something the loop called is stuck and the agent restarts itself rather than stay silent.
var lastBeat atomic.Int64

const stuckAfter = 5 * time.Minute

func watchStuck(log *slog.Logger) {
	for range time.Tick(30 * time.Second) {
		if at := lastBeat.Load(); at != 0 && time.Since(time.Unix(at, 0)) > stuckAfter {
			log.Error("stuck: no heartbeat sent for 5 minutes, restarting")
			os.Exit(1) // systemd starts it again
		}
	}
}

// ensureKillMode makes systemd stop only the agent itself on a restart, not everything it started. A pm2 daemon
// that a `pm2 jlist` happened to start belongs to the agent's cgroup, and restarting the agent must not take down
// the apps under it. install.sh writes this into the unit; servers installed before get it here.
func ensureKillMode(log *slog.Logger) {
	const dir = "/etc/systemd/system/deployer-agent.service.d"
	const file = dir + "/10-killmode.conf"
	if _, err := os.Stat(file); err == nil || os.Getenv("INVOCATION_ID") == "" {
		return // already there, or not running under systemd
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Warn("couldn't set KillMode", "err", err)
		return
	}
	if err := os.WriteFile(file, []byte("[Service]\nKillMode=process\n"), 0o644); err != nil {
		log.Warn("couldn't set KillMode", "err", err)
		return
	}
	_ = exec.Command("systemctl", "daemon-reload").Run()
}

const configPath = "/etc/deployer-agent/config.json"

type config struct {
	URL   string `json:"url"`   // wss://…/agent/ws
	Token string `json:"token"` // dpagt_… (vecagt_… from before the rename)
	// Other addresses of the control plane, tried in turn when `url` can't be reached. Set with setControlUrls
	// before the dashboard moves to a new address, so agents follow it without anyone logging in to the servers.
	FallbackURLs []string `json:"fallbackUrls,omitempty"`
}

// addresses: where to dial, in order.
func (c config) addresses() []string {
	return append([]string{c.URL}, c.FallbackURLs...)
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
		fmt.Fprintf(os.Stderr, "usage: deployer-agent [run|version|inventory|uninstall]\n")
		os.Exit(2)
	}
}

func uninstall() {
	if os.Geteuid() != 0 {
		fmt.Fprintln(os.Stderr, "run as root: sudo deployer-agent uninstall")
		os.Exit(1)
	}
	_ = exec.Command("systemctl", "disable", "--now", "deployer-agent").Run()
	_ = os.Remove("/etc/systemd/system/deployer-agent.service")
	_ = exec.Command("systemctl", "daemon-reload").Run()
	_ = os.RemoveAll("/etc/deployer-agent")
	_ = os.Remove("/usr/local/bin/deployer-agent")
	fmt.Println("deployer-agent removed")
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
	ensureKillMode(log)
	go watchStuck(log)

	backoff := time.Second
	at := 0 // which of the control plane's addresses is being tried
	for ctx.Err() == nil {
		// Re-read each time, so addresses set with setControlUrls apply from the next connection.
		if c, err := loadConfig(); err == nil {
			cfg = c
		}
		addrs := cfg.addresses()
		at %= len(addrs)
		try := cfg
		try.URL = addrs[at]
		started := time.Now()
		err := session(ctx, try, log)
		liveSend.Store(nil)
		lastBeat.Store(0)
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
		} else if len(addrs) > 1 {
			// Couldn't connect, or was dropped straight away: try the next address.
			at++
			log.Info("trying the next control plane address", "url", addrs[at%len(addrs)])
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

	lastBeat.Store(time.Now().Unix())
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
			lastBeat.Store(time.Now().Unix())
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
	case "readLiveLog":
		// Reads only, a little at a time, so it doesn't take the task slot.
		go func() {
			if m.Args.ReadLiveLog == nil {
				sendLive(result(m.ID, errors.New("readLiveLog without its arguments")))
				return
			}
			data, err := readLiveLog(ctx, *m.Args.ReadLiveLog)
			r := result(m.ID, err)
			r.Data = data
			sendLive(r)
		}()
	case "deploy", "componentAction", "removeDeployment", "removeComponent", "backupDatabase", "restoreDatabase", "packLegacyFiles", "packFiles", "unpackFiles", "copyLegacyFiles", "localDatabase", "lanAccess", "setLocalName", "moveDatabase":
		fn, err := deployCommand(ctx, m)
		if err != nil {
			sendLive(result(m.ID, err))
			return
		}
		log.Info("running", "command", m.Name)
		startTask(m.ID, log, fn, func(error) { sendLive(collectInventory(ctx)) })
	case "readTableSizes":
		// Reads only, quickly, so it doesn't take the task slot.
		go func() {
			if m.Args.ReadTableSizes == nil {
				sendLive(result(m.ID, errors.New("readTableSizes without its arguments")))
				return
			}
			data, err := readTableSizes(ctx, *m.Args.ReadTableSizes)
			r := result(m.ID, err)
			r.Data = data
			sendLive(r)
		}()
	case "deleteLocalDump":
		// Deletes one file, so it doesn't take the task slot.
		go func() {
			if m.Args.DeleteLocalDump == nil {
				sendLive(result(m.ID, errors.New("deleteLocalDump without its arguments")))
				return
			}
			data, err := deleteLocalDump(*m.Args.DeleteLocalDump)
			r := result(m.ID, err)
			r.Data = data
			sendLive(r)
		}()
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
	case "setControlUrls":
		go func() {
			r := result(m.ID, setControlURLs(cfg.Token, m.Args.ControlURLs))
			sendLive(r)
		}()
	case "readRequestStats":
		// Reads the access logs and sends back counts only, so it doesn't take the task slot.
		go func() {
			var spec requestStatsSpec
			if m.Args.ReadRequestStats != nil {
				spec = *m.Args.ReadRequestStats
			}
			data, err := readRequestStats(ctx, spec)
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
	case "applyTunnel":
		if m.Args.ApplyTunnel == nil {
			sendLive(result(m.ID, errors.New("applyTunnel without its arguments")))
			return
		}
		spec := *m.Args.ApplyTunnel
		log.Info("applying tunnel", "names", len(spec.Proxies))
		startTask(m.ID, log, func(out io.Writer) error { return applyTunnel(ctx, spec, out) }, func(error) { sendLive(collectInventory(ctx)) })
	case "applyCloudflared":
		if m.Args.ApplyCloudflared == nil {
			sendLive(result(m.ID, errors.New("applyCloudflared without its arguments")))
			return
		}
		spec := *m.Args.ApplyCloudflared
		log.Info("applying cloudflare tunnel", "version", spec.Version, "remove", spec.Token == nil)
		startTask(m.ID, log, func(out io.Writer) error { return applyCloudflared(ctx, spec, out) }, func(error) { sendLive(collectInventory(ctx)) })
	case "applyVirtualDirs":
		if m.Args.ApplyVirtualDirs == nil {
			sendLive(result(m.ID, errors.New("applyVirtualDirs without its arguments")))
			return
		}
		spec := *m.Args.ApplyVirtualDirs
		log.Info("applying virtual directories", "code", spec.Code, "component", spec.Component, "dirs", len(spec.Dirs))
		startTask(m.ID, log, func(out io.Writer) error { return applyVirtualDirs(ctx, spec, out) }, nil)
	case "serverCleanup":
		if m.Args.ServerCleanup == nil {
			sendLive(result(m.ID, errors.New("serverCleanup without its arguments")))
			return
		}
		spec := *m.Args.ServerCleanup
		log.Info("server cleanup", "apps", len(spec.Apps), "sites", len(spec.Sites), "dryRun", spec.DryRun)
		startTask(m.ID, log, func(out io.Writer) error { return serverCleanup(ctx, spec, out) }, func(error) { sendLive(collectInventory(ctx)) })
	case "localBackup":
		if m.Args.LocalBackup == nil {
			sendLive(result(m.ID, errors.New("localBackup without its arguments")))
			return
		}
		spec := *m.Args.LocalBackup
		log.Info("local backup", "database", spec.Database)
		startDataTask(m.ID, log, func(out io.Writer) (map[string]string, error) { return localBackup(ctx, spec, out) }, func(error) { sendLive(collectInventory(ctx)) })
	case "uploadLocalBackup":
		if m.Args.UploadLocal == nil {
			sendLive(result(m.ID, errors.New("uploadLocalBackup without its arguments")))
			return
		}
		spec := *m.Args.UploadLocal
		log.Info("uploading local backup", "file", spec.File)
		startTask(m.ID, log, func(out io.Writer) error { return uploadLocalBackup(ctx, spec, out) }, nil)
	case "reportSeeds":
		if m.Args.ReportSeeds == nil {
			sendLive(result(m.ID, errors.New("reportSeeds without its arguments")))
			return
		}
		spec := *m.Args.ReportSeeds
		if !spec.Apply {
			// Checking only reads, so it doesn't take the task slot.
			go func() {
				data, err := checkReportSeeds(ctx, spec)
				r := result(m.ID, err)
				r.Data = data
				sendLive(r)
			}()
			return
		}
		log.Info("syncing report seeds", "code", spec.Code, "component", spec.Component)
		startTask(m.ID, log, func(out io.Writer) error { return syncReportSeeds(ctx, spec, out) }, nil)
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
	case m.Name == "removeComponent" && m.Args.RemoveComponent != nil:
		r := *m.Args.RemoveComponent
		return func(out io.Writer) error { return removeComponentFiles(ctx, r, out) }, nil
	case m.Name == "backupDatabase" && m.Args.BackupDatabase != nil:
		b := *m.Args.BackupDatabase
		return func(out io.Writer) error { return backupDatabase(ctx, b, out) }, nil
	case m.Name == "restoreDatabase" && m.Args.RestoreDatabase != nil:
		r := *m.Args.RestoreDatabase
		return func(out io.Writer) error { return restoreDatabase(ctx, r, out) }, nil
	case m.Name == "packLegacyFiles" && m.Args.PackLegacyFiles != nil:
		p := *m.Args.PackLegacyFiles
		return func(out io.Writer) error { return packLegacyFiles(ctx, p, out) }, nil
	case m.Name == "packFiles" && m.Args.PackFiles != nil:
		p := *m.Args.PackFiles
		return func(out io.Writer) error { return packFiles(ctx, p, out) }, nil
	case m.Name == "copyLegacyFiles" && m.Args.CopyLegacyFiles != nil:
		c := *m.Args.CopyLegacyFiles
		return func(out io.Writer) error { return copyLegacyFiles(ctx, c, out) }, nil
	case m.Name == "localDatabase" && m.Args.LocalDatabase != nil:
		l := *m.Args.LocalDatabase
		return func(out io.Writer) error { return localDatabase(ctx, l, out) }, nil
	case m.Name == "moveDatabase" && m.Args.MoveDatabase != nil:
		l := *m.Args.MoveDatabase
		return func(out io.Writer) error { return moveDatabase(ctx, l, out) }, nil
	case m.Name == "setLocalName" && m.Args.SetLocalName != nil:
		l := *m.Args.SetLocalName
		return func(out io.Writer) error { return setLocalName(ctx, l, out) }, nil
	case m.Name == "lanAccess" && m.Args.LanAccess != nil:
		l := *m.Args.LanAccess
		return func(out io.Writer) error { return lanAccess(ctx, l, out) }, nil
	case m.Name == "unpackFiles" && m.Args.UnpackFiles != nil:
		u := *m.Args.UnpackFiles
		return func(out io.Writer) error { return unpackFiles(ctx, u, out) }, nil
	}
	return nil, fmt.Errorf("%s without its arguments", m.Name)
}

// setControlURLs saves the control plane's addresses (the first is tried first). Takes effect at the next
// reconnect; the current connection stays up.
func setControlURLs(token string, urls []string) error {
	if len(urls) == 0 || len(urls) > 5 {
		return errors.New("give between 1 and 5 addresses")
	}
	for _, u := range urls {
		if !(strings.HasPrefix(u, "wss://") || strings.HasPrefix(u, "ws://")) || !strings.HasSuffix(u, "/agent/ws") || len(u) > 300 {
			return fmt.Errorf("%q isn't a control plane address (wss://host/agent/ws)", u)
		}
	}
	b, err := json.MarshalIndent(config{URL: urls[0], Token: token, FallbackURLs: urls[1:]}, "", "  ")
	if err != nil {
		return err
	}
	tmp := configPath + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, configPath)
}

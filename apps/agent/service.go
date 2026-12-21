//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Other apps' containers (kind service or worker), run as the deploy spec says rather than as VEC's backend is: their
// own port, health path, folders and migrate command. A service is routed by its hostnames like the backend, and also
// gets a fixed internal address: a Caddy server of its own on a port that stays the same across deploys and always
// points at the live container, so other components (a worker calling its API) can be given that address once. A
// worker has no port: on a deploy its old container stops before the new one starts, so two never run at once.

const (
	labelKind         = "deployer.kind"
	internalPortFirst = 3200
	internalPortLast  = 3299
)

var (
	reVolume      = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,200}$`)
	reHealthPath  = regexp.MustCompile(`^/[A-Za-z0-9._~/-]{0,200}$`)
	reInternalRef = regexp.MustCompile(`\{\{internal:([a-z0-9-]+)\}\}`)
)

func isAppKind(kind string) bool { return kind == "service" || kind == "worker" }

func (s *deploySpec) validateApp() error {
	if s.Kind == "service" {
		if s.Port == nil || *s.Port < 1 || *s.Port > 65535 {
			return errors.New("a service needs its port")
		}
		if s.HealthPath != "" && !reHealthPath.MatchString(s.HealthPath) {
			return fmt.Errorf("bad health path %q", s.HealthPath)
		}
	} else if len(s.Hostnames) > 0 || len(s.MigrateCommand) > 0 {
		return errors.New("a worker has no hostnames or migrate command")
	}
	if len(s.Volumes) > 10 {
		return errors.New("too many volumes")
	}
	for _, v := range s.Volumes {
		if !reVolume.MatchString(v) || strings.Contains(v, "..") {
			return fmt.Errorf("bad volume %q", v)
		}
	}
	if err := checkServerFolders(s.ServerFolders, s.Volumes); err != nil {
		return err
	}
	if len(s.MigrateCommand) > 20 {
		return errors.New("migrate command too long")
	}
	for _, a := range s.MigrateCommand {
		if a == "" || len(a) > 200 || strings.ContainsAny(a, "\x00\r\n") {
			return errors.New("bad migrate command")
		}
	}
	return nil
}

// volumeDir is where a container folder is kept on the server: /app/server/storage -> <component dir>/vol-app-server-storage.
func volumeDir(code, component, path string) string {
	name := strings.ReplaceAll(strings.Trim(path, "/"), "/", "-")
	return filepath.Join(componentDir(code, component), "vol-"+name)
}

func volumeArgs(s deploySpec) []string {
	var args []string
	for _, v := range s.Volumes {
		args = append(args, "-v", volumeDir(s.Code, s.Component, v)+":"+v)
	}
	return args
}

func ensureVolumes(s deploySpec) error {
	if err := os.MkdirAll(componentDir(s.Code, s.Component), 0o755); err != nil {
		return err
	}
	for _, v := range s.Volumes {
		p := volumeDir(s.Code, s.Component, v)
		if err := os.MkdirAll(p, 0o755); err != nil {
			return err
		}
		if err := os.Chown(p, appUID, appUID); err != nil {
			return err
		}
	}
	return nil
}

// ---- internal addresses

func internalServer(code, component string) string { return "vecint-" + code + "-" + component }

type internalInfo struct {
	Port     int
	Upstream string
}

// internalServers lists the internal Caddy servers: name -> its port and current upstream.
func internalServers(ctx context.Context) map[string]internalInfo {
	out := map[string]internalInfo{}
	b, status, err := caddy(ctx, http.MethodGet, "/config/apps/http/servers", nil)
	if err != nil || status != http.StatusOK {
		return out
	}
	var servers map[string]struct {
		Listen []string `json:"listen"`
		Routes []struct {
			Handle []struct {
				Upstreams []struct {
					Dial string `json:"dial"`
				} `json:"upstreams"`
			} `json:"handle"`
		} `json:"routes"`
	}
	if json.Unmarshal(b, &servers) != nil {
		return out
	}
	for name, s := range servers {
		if !strings.HasPrefix(name, "vecint-") || len(s.Listen) == 0 {
			continue
		}
		_, p, _ := strings.Cut(s.Listen[0][strings.LastIndex(s.Listen[0], ":"):], ":")
		port, err := strconv.Atoi(p)
		if err != nil {
			continue
		}
		info := internalInfo{Port: port}
		for _, r := range s.Routes {
			for _, h := range r.Handle {
				for _, u := range h.Upstreams {
					info.Upstream = u.Dial
				}
			}
		}
		out[name] = info
	}
	return out
}

// internalURL is how other containers reach a service's internal address.
func internalURL(port int) string {
	if hostNet() {
		return fmt.Sprintf("http://127.0.0.1:%d", port)
	}
	return fmt.Sprintf("http://deployer-caddy:%d", port)
}

// pointInternal makes the service's internal Caddy server send its traffic to upstream, creating it (on a free port in
// 3200-3299) the first time. Its port never changes after that.
func pointInternal(ctx context.Context, code, component, upstream string) (int, error) {
	name := internalServer(code, component)
	all := internalServers(ctx)
	port := 0
	if cur, ok := all[name]; ok {
		port = cur.Port
	} else {
		taken := map[int]bool{}
		for _, s := range all {
			taken[s.Port] = true
		}
		for p := internalPortFirst; p <= internalPortLast; p++ {
			if !taken[p] && (!hostNet() || !canConnect("127.0.0.1", p)) {
				port = p
				break
			}
		}
		if port == 0 {
			return 0, errors.New("no free internal port in 3200-3299")
		}
	}
	listen := ":" + strconv.Itoa(port)
	if hostNet() {
		listen = "127.0.0.1:" + strconv.Itoa(port) // only this machine; the tunnel and the LAN use other ports
	}
	server := map[string]any{
		"listen":          []string{listen},
		"automatic_https": map[string]any{"disable": true},
		"routes": []any{map[string]any{
			"handle": []map[string]any{{
				"handler":            "reverse_proxy",
				"upstreams":          []map[string]string{{"dial": upstream}},
				"stream_close_delay": streamCloseDelay,
			}},
		}},
	}
	b, status, err := caddy(ctx, http.MethodPost, "/config/apps/http/servers/"+name, server)
	if err != nil {
		return 0, fmt.Errorf("caddy admin API: %w", err)
	}
	if status >= 300 {
		return 0, fmt.Errorf("caddy couldn't set up the internal address on port %d (%d): %s", port, status, strings.TrimSpace(string(b)))
	}
	return port, nil
}

// resolveInternalRefs replaces {{internal:<component>}} in env values with that component's internal address.
func resolveInternalRefs(ctx context.Context, code string, env map[string]string) error {
	var servers map[string]internalInfo
	for k, v := range env {
		var missing string
		nv := reInternalRef.ReplaceAllStringFunc(v, func(m string) string {
			comp := reInternalRef.FindStringSubmatch(m)[1]
			if servers == nil {
				servers = internalServers(ctx)
			}
			s, ok := servers[internalServer(code, comp)]
			if !ok {
				missing = comp
				return m
			}
			return internalURL(s.Port)
		})
		if missing != "" {
			return fmt.Errorf("%s refers to %s, which isn't deployed here yet (deploy it first)", k, missing)
		}
		env[k] = nv
	}
	return nil
}

// ---- deploy

func deployApp(ctx context.Context, s deploySpec, out io.Writer) error {
	if err := s.validateApp(); err != nil {
		return err
	}
	ref := s.Image + ":" + s.Version
	fmt.Fprintf(out, "Deploying %s %s for %s (%s)\n", s.Component, s.Version, s.Code, s.Kind)
	if err := os.MkdirAll(filepath.Join(deploymentsDir, s.Code), 0o755); err != nil {
		return err
	}
	if err := ensureVolumes(s); err != nil {
		return fmt.Errorf("creating folders: %w", err)
	}
	folderArgs, err := resolveServerFolders(s.ServerFolders)
	if err != nil {
		return err
	}
	for _, f := range s.ServerFolders {
		fmt.Fprintf(out, "Server folder %s → %s (read-only)\n", f.Host, f.Path)
	}

	env := map[string]string{}
	for k, v := range s.Env {
		env[k] = v
	}
	if err := resolveInternalRefs(ctx, s.Code, env); err != nil {
		return err
	}
	hostPort := 0
	if s.Kind == "service" {
		env["PORT"] = strconv.Itoa(*s.Port)
		if hostNet() {
			p, err := freeHostPort(ctx)
			if err != nil {
				return err
			}
			hostPort = p
			env["PORT"] = strconv.Itoa(p)
		}
	}
	envFile := envFilePath(s.Code, s.Component)
	if err := writeEnvFile(envFile, env); err != nil {
		return fmt.Errorf("writing env file: %w", err)
	}
	fmt.Fprintf(out, "Wrote %s (%d values, mode 600)\n", envFile, len(env))

	fmt.Fprintf(out, "\n==> Pulling %s\n", ref)
	if err := pull(ctx, ref, s.Registry, out); err != nil {
		return fmt.Errorf("pull failed: %w", err)
	}

	if len(s.MigrateCommand) > 0 && s.Migrate {
		fmt.Fprintf(out, "\n==> %s\n", strings.Join(s.MigrateCommand, " "))
		oneOff := fmt.Sprintf("deployer-%s-%s-migrate", s.Code, s.Component)
		_ = docker(ctx, io.Discard, "rm", "-f", oneOff)
		mctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
		args := append([]string{"run", "--rm"}, networkArgs()...)
		args = append(args, "--env-file", envFile, "--name", oneOff)
		args = append(append(args, volumeArgs(s)...), folderArgs...)
		args = append(append(args, "--entrypoint", s.MigrateCommand[0], ref), s.MigrateCommand[1:]...)
		err := docker(mctx, out, args...)
		cancel()
		if err != nil {
			return fmt.Errorf("the migrate command failed: %w", err)
		}
	}

	// A worker's old container stops first (two must not run at once); it's started again if the new one fails.
	var stopped []string
	if s.Kind == "worker" {
		olds, _ := managedContainers(ctx, s.Code, s.Component)
		for _, c := range olds {
			if c.State == "running" {
				fmt.Fprintf(out, "\n==> Stopping %s first (a worker runs once)\n", c.Name)
				if err := docker(ctx, out, "stop", "-t", "30", c.Name); err != nil {
					return fmt.Errorf("stopping %s: %w", c.Name, err)
				}
				stopped = append(stopped, c.Name)
			}
		}
	}
	restoreOld := func() {
		for _, n := range stopped {
			fmt.Fprintf(out, "Starting %s again\n", n)
			_ = docker(context.Background(), io.Discard, "start", n)
		}
	}

	name := fmt.Sprintf("deployer-%s-%s-%d", s.Code, s.Component, time.Now().Unix())
	fmt.Fprintf(out, "\n==> Starting %s\n", name)
	args := append([]string{"run", "-d", "--name", name}, networkArgs()...)
	args = append(args, "--restart", "unless-stopped", "--env-file", envFile,
		"--label", "deployer.managed=1", "--label", "deployer.code="+s.Code, "--label", "deployer.component="+s.Component,
		"--label", "deployer.version="+s.Version, "--label", labelKind+"="+s.Kind)
	if hostPort > 0 {
		args = append(args, "--label", labelHostPort+"="+strconv.Itoa(hostPort))
	}
	args = append(append(append(args, volumeArgs(s)...), folderArgs...), ref)
	if err := docker(ctx, out, args...); err != nil {
		restoreOld()
		return fmt.Errorf("starting the container: %w", err)
	}
	fail := func(err error) error {
		fmt.Fprintf(out, "\n--- last lines of %s ---\n", name)
		_ = docker(context.Background(), out, "logs", "--tail", "60", name)
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		restoreOld()
		return fmt.Errorf("%w; the new container was removed and the old one (if any) keeps running", err)
	}

	if s.Kind == "worker" {
		if err := waitWorker(ctx, name, 3*time.Minute, out); err != nil {
			return fail(err)
		}
		retireOld(ctx, s.Code, s.Component, name, 0, out)
		fmt.Fprintf(out, "\nDone: %s %s is running.\n", s.Component, s.Version)
		return nil
	}

	addr := fmt.Sprintf("%s:%d", name, *s.Port)
	check := ""
	if hostPort > 0 {
		addr = fmt.Sprintf("127.0.0.1:%d", hostPort)
		check = addr
	} else if ip := containerIP(ctx, name); ip != "" {
		check = fmt.Sprintf("%s:%d", ip, *s.Port)
	}
	if err := waitService(ctx, name, check, s.HealthPath, s.Version, 3*time.Minute, out); err != nil {
		return fail(err)
	}
	if len(s.Hostnames) > 0 {
		fmt.Fprintf(out, "\n==> Routing %s to %s\n", strings.Join(s.Hostnames, ", "), name)
		if err := pointRoute(ctx, s.Code, s.Component, s.Hostnames, addr); err != nil {
			return fail(err)
		}
	}
	port, err := pointInternal(ctx, s.Code, s.Component, addr)
	if err != nil {
		return fail(err)
	}
	fmt.Fprintf(out, "Internal address: %s\n", internalURL(port))
	if err := lanSync(ctx, s.Code, s.Component, out); err != nil {
		return err
	}
	retireOld(ctx, s.Code, s.Component, name, s.DrainSecs, out)
	fmt.Fprintf(out, "\nDone: %s %s is live.\n", s.Component, s.Version)
	return nil
}

// waitService waits until the service answers its health path with 200 (and, when the answer says which version or
// commit it is, that it's this one). Without a health path, until it accepts connections and Docker's own health
// check (if the image has one) passes.
func waitService(ctx context.Context, name, addr, path, version string, timeout time.Duration, out io.Writer) error {
	deadline := time.Now().Add(timeout)
	last := ""
	for time.Now().Before(deadline) {
		state, _ := dockerOut(ctx, "inspect", "-f", "{{.State.Status}}", name)
		if state == "exited" || state == "dead" {
			return errors.New("the container stopped during startup")
		}
		if addr != "" {
			if path == "" {
				host, p, _ := strings.Cut(addr, ":")
				port, _ := strconv.Atoi(p)
				health, _ := dockerOut(ctx, "inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{end}}", name)
				if canConnect(host, port) && (health == "" || health == "healthy") {
					fmt.Fprintf(out, "Answering on %s\n", addr)
					return nil
				}
			} else {
				hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
				req, _ := http.NewRequestWithContext(hctx, http.MethodGet, "http://"+addr+path, nil)
				res, err := http.DefaultClient.Do(req)
				if err == nil {
					b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
					res.Body.Close()
					var h struct {
						Status  string `json:"status"`
						Version string `json:"version"`
						Commit  string `json:"commit"`
					}
					_ = json.Unmarshal(b, &h)
					if res.StatusCode == http.StatusOK {
						cancel()
						if (h.Version != "" || h.Commit != "") && h.Version != version && h.Commit != version {
							return fmt.Errorf("the container reports version %q, commit %q; expected %s", h.Version, h.Commit, version)
						}
						fmt.Fprintf(out, "Healthy: %s\n", strings.TrimSpace(string(b)))
						return nil
					}
					if s := fmt.Sprintf("%d %s", res.StatusCode, h.Status); s != last {
						fmt.Fprintf(out, "  %s: %s\n", path, s)
						last = s
					}
				}
				cancel()
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return fmt.Errorf("not healthy after %s", timeout)
}

// waitWorker waits for Docker's health check to pass when the image has one, or else for the container to keep
// running for 15 seconds.
func waitWorker(ctx context.Context, name string, timeout time.Duration, out io.Writer) error {
	deadline := time.Now().Add(timeout)
	started := time.Now()
	last := ""
	for time.Now().Before(deadline) {
		raw, _ := dockerOut(ctx, "inspect", "-f", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", name)
		state, health, _ := strings.Cut(raw, " ")
		if state == "exited" || state == "dead" {
			return errors.New("the container stopped during startup")
		}
		switch {
		case health == "healthy":
			fmt.Fprintln(out, "Healthy (its own health check passes)")
			return nil
		case health == "" && state == "running" && time.Since(started) > 15*time.Second:
			fmt.Fprintln(out, "Running (the image has no health check)")
			return nil
		}
		if health != "" && health != last {
			fmt.Fprintf(out, "  health: %s\n", health)
			last = health
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return fmt.Errorf("not healthy after %s", timeout)
}

// ---- which container is live

// liveContainers maps "code/component" -> the container that's live: the one a route or internal address points at,
// or a worker's newest running container.
func liveContainers(ctx context.Context, cs []containerInfo) map[string]string {
	out := map[string]string{}
	routes := liveUpstreams(ctx)
	for _, c := range cs {
		code, comp := c.Labels["deployer.code"], c.Labels["deployer.component"]
		if routes[routeID(code, comp)] == c.Name {
			out[code+"/"+comp] = c.Name
		}
	}
	for name, s := range internalServers(ctx) {
		rest := strings.TrimPrefix(name, "vecint-")
		host, port, _ := strings.Cut(s.Upstream, ":")
		if host == "127.0.0.1" {
			host = containerByHostPort(cs, port)
		}
		for _, c := range cs {
			if c.Name == host {
				key := c.Labels["deployer.code"] + "/" + c.Labels["deployer.component"]
				if c.Labels["deployer.code"]+"-"+c.Labels["deployer.component"] == rest {
					out[key] = c.Name
				}
			}
		}
	}
	for _, c := range cs { // newest first
		key := c.Labels["deployer.code"] + "/" + c.Labels["deployer.component"]
		if c.Labels[labelKind] == "worker" && out[key] == "" && c.State == "running" {
			out[key] = c.Name
		}
	}
	return out
}

// actionTarget is the container a restart/stop/start acts on: the live one, or for an app's component the newest one
// (a stopped worker or service has no live container to find).
func actionTarget(ctx context.Context, code, component string) string {
	cs, _ := managedContainers(ctx, code, component)
	if n := liveContainers(ctx, cs)[code+"/"+component]; n != "" {
		return n
	}
	if len(cs) > 0 && isAppKind(cs[0].Labels[labelKind]) {
		return cs[0].Name
	}
	return ""
}

// removeAppComponents removes some components of a client (another app's deployment), leaving the rest.
func removeAppComponents(ctx context.Context, r removeSpec, out io.Writer) error {
	for _, comp := range r.Components {
		if !reCode.MatchString(comp) {
			return fmt.Errorf("bad component %q", comp)
		}
	}
	for _, comp := range r.Components {
		cs, err := managedContainers(ctx, r.Code, comp)
		if err != nil {
			return err
		}
		for _, c := range cs {
			fmt.Fprintf(out, "Removing container %s\n", c.Name)
			if err := docker(ctx, io.Discard, "rm", "-f", c.Name); err != nil {
				return err
			}
		}
		if err := removeDirsRoutes(ctx, r.Code, comp, out); err != nil {
			return err
		}
		if _, status, _ := caddy(ctx, http.MethodGet, "/id/"+routeID(r.Code, comp), nil); status == http.StatusOK {
			if _, status, err := caddy(ctx, http.MethodDelete, "/id/"+routeID(r.Code, comp), nil); err != nil || status >= 300 {
				return fmt.Errorf("removing Caddy route %s failed (%d): %v", routeID(r.Code, comp), status, err)
			}
			fmt.Fprintf(out, "Removed Caddy route %s\n", routeID(r.Code, comp))
		}
		if _, ok := internalServers(ctx)[internalServer(r.Code, comp)]; ok {
			if _, status, err := caddy(ctx, http.MethodDelete, "/config/apps/http/servers/"+internalServer(r.Code, comp), nil); err != nil || status >= 300 {
				return fmt.Errorf("removing the internal address of %s failed (%d): %v", comp, status, err)
			}
			fmt.Fprintf(out, "Removed the internal address of %s\n", comp)
		}
		if r.DeleteFiles {
			for _, p := range []string{componentDir(r.Code, comp), envFilePath(r.Code, comp)} {
				if filepath.Dir(filepath.Dir(p)) != deploymentsDir {
					return fmt.Errorf("refusing to delete %s", p)
				}
				if _, err := os.Stat(p); err == nil {
					if err := os.RemoveAll(p); err != nil {
						return err
					}
					fmt.Fprintf(out, "Deleted %s\n", p)
				}
			}
		}
	}
	return nil
}

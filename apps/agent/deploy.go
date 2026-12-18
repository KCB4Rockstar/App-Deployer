//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Deployments run as containers the agent starts itself, labelled so they can be found again. Caddy routes each
// component's hostnames to its live container by name on the deployer network. Nothing here takes a command line from
// the control plane: it sends a typed spec, which is checked before anything runs.

const (
	vecRoot        = "/opt/deployer"
	deploymentsDir = "/opt/deployer/deployments"
	caddySocket    = "/opt/deployer/caddy/run/admin.sock"
	meiliEnvFile   = "/opt/deployer/meili/meili.env"
	appUID         = 1000 // the image's `node` user
	apiPort        = 3000
)

var (
	reCode     = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}$`)
	reImage    = regexp.MustCompile(`^ghcr\.io/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9._-]{1,100}$`)
	reVersion  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	reHostname = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	reEnvKey   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	reIndex    = regexp.MustCompile(`^[a-z0-9_-]+$`)
)

// Folders of an API component that outlive its containers, mounted at /app/<name>.
var apiDataDirs = []string{"public", "views", "sketches", "expenses", "logs"}

type deploySpec struct {
	Code        string            `json:"code"`
	Component   string            `json:"component"`
	Image       string            `json:"image"`
	Version     string            `json:"version"`
	Hostnames   []string          `json:"hostnames"`
	Env         map[string]string `json:"env"`
	Registry    *registryAuth     `json:"registry"`
	SearchIndex *string           `json:"searchIndex"`
	Migrate     bool              `json:"migrate"`
	DrainSecs   int               `json:"drainSeconds"`
	Kind        string            `json:"kind"`       // api (default) | spa | service | worker
	SiteConfig  map[string]string `json:"siteConfig"` // spa: written as config.json
	// service and worker (see service.go)
	Port           *int           `json:"port"`
	HealthPath     string         `json:"healthPath"`
	Volumes        []string       `json:"volumes"`
	ServerFolders  []serverFolder `json:"serverFolders"` // read-only, see serverfolders.go
	MigrateCommand []string       `json:"migrateCommand"`
}

type registryAuth struct {
	Server   string `json:"server"`
	Username string `json:"username"`
	Password string `json:"password"`
}

type componentActionSpec struct {
	Code      string `json:"code"`
	Component string `json:"component"`
	Action    string `json:"action"` // restart | stop | start
}

type removeSpec struct {
	Code        string   `json:"code"`
	DeleteFiles bool     `json:"deleteFiles"`
	Components  []string `json:"components"` // only these (another app's deployment for the same client)
}

func (s *deploySpec) validate() error {
	switch {
	case !reCode.MatchString(s.Code):
		return fmt.Errorf("bad deployment code %q", s.Code)
	case !reCode.MatchString(s.Component):
		return fmt.Errorf("bad component %q", s.Component)
	case !reImage.MatchString(s.Image):
		return fmt.Errorf("image %q isn't a GHCR image (ghcr.io/<owner>/<name>, without a tag)", s.Image)
	case !reVersion.MatchString(s.Version):
		return fmt.Errorf("bad version %q", s.Version)
	case len(s.Hostnames) == 0 && !isAppKind(s.Kind):
		return errors.New("no hostnames")
	case s.DrainSecs < 0 || s.DrainSecs > 600:
		return errors.New("drain time out of range")
	case s.Kind != "" && s.Kind != "api" && s.Kind != "spa" && !isAppKind(s.Kind):
		return fmt.Errorf("unknown kind %q", s.Kind)
	case len(s.SiteConfig) > 50:
		return errors.New("site config too large")
	}
	for k := range s.SiteConfig {
		if !reEnvKey.MatchString(k) {
			return fmt.Errorf("bad site config key %q", k)
		}
	}
	for _, h := range s.Hostnames {
		if !reHostname.MatchString(h) {
			return fmt.Errorf("bad hostname %q", h)
		}
	}
	for k, v := range s.Env {
		if !reEnvKey.MatchString(k) {
			return fmt.Errorf("bad env key %q", k)
		}
		if strings.ContainsAny(v, "\r\n\x00") {
			return fmt.Errorf("env %s has a line break, which an env file can't hold", k)
		}
	}
	if s.SearchIndex != nil && !reIndex.MatchString(*s.SearchIndex) {
		return fmt.Errorf("bad search index %q", *s.SearchIndex)
	}
	if s.Registry != nil && s.Registry.Server != "ghcr.io" {
		return fmt.Errorf("registry %q isn't allowed", s.Registry.Server)
	}
	return nil
}

func componentDir(code, component string) string {
	return filepath.Join(deploymentsDir, code, component)
}

func envFilePath(code, component string) string {
	return filepath.Join(deploymentsDir, code, component+".env")
}

func routeID(code, component string) string { return "deployer-" + code + "-" + component }

// ---- docker helpers

// docker runs a docker command, streaming its output, and fails with the exit status.
func docker(ctx context.Context, out io.Writer, args ...string) error {
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	cmd.Stdout = out
	cmd.Stderr = out
	return cmd.Run()
}

// dockerOut runs a docker command and returns its stdout.
func dockerOut(ctx context.Context, args ...string) (string, error) {
	out, err := run(ctx, 60*time.Second, "docker", args...)
	return strings.TrimSpace(string(out)), err
}

type containerInfo struct {
	ID      string
	Name    string
	Image   string
	Labels  map[string]string
	State   string
	Health  string
	Started string
	Created string
	IP      string
}

// managedContainers lists the containers the agent started, optionally for one deployment/component.
func managedContainers(ctx context.Context, code, component string) ([]containerInfo, error) {
	args := []string{"ps", "-aq", "--no-trunc", "--filter", "label=deployer.managed=1"}
	if code != "" {
		args = append(args, "--filter", "label=deployer.code="+code)
	}
	if component != "" {
		args = append(args, "--filter", "label=deployer.component="+component)
	}
	ids, err := dockerOut(ctx, args...)
	if err != nil {
		return nil, err
	}
	if ids == "" {
		return nil, nil
	}
	raw, err := dockerOut(ctx, append([]string{"inspect"}, strings.Fields(ids)...)...)
	if err != nil {
		return nil, err
	}
	var items []struct {
		ID      string `json:"Id"`
		Name    string `json:"Name"`
		Created string `json:"Created"`
		Config  struct {
			Image  string            `json:"Image"`
			Labels map[string]string `json:"Labels"`
		} `json:"Config"`
		State struct {
			Status    string `json:"Status"`
			StartedAt string `json:"StartedAt"`
			Health    *struct {
				Status string `json:"Status"`
			} `json:"Health"`
		} `json:"State"`
		NetworkSettings struct {
			Networks map[string]struct {
				IPAddress string `json:"IPAddress"`
			} `json:"Networks"`
		} `json:"NetworkSettings"`
	}
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		return nil, err
	}
	out := make([]containerInfo, 0, len(items))
	for _, it := range items {
		c := containerInfo{
			ID: it.ID, Name: strings.TrimPrefix(it.Name, "/"), Image: it.Config.Image, Labels: it.Config.Labels,
			State: it.State.Status, Started: it.State.StartedAt, Created: it.Created,
		}
		if it.State.Health != nil {
			c.Health = it.State.Health.Status
		}
		if n, ok := it.NetworkSettings.Networks["deployer"]; ok {
			c.IP = n.IPAddress
		}
		out = append(out, c)
	}
	// Newest first.
	sort.Slice(out, func(i, j int) bool { return out[i].Created > out[j].Created })
	return out, nil
}

func containerIP(ctx context.Context, name string) string {
	ip, _ := dockerOut(ctx, "inspect", "-f", `{{(index .NetworkSettings.Networks "deployer").IPAddress}}`, name)
	return ip
}

// ---- caddy admin API (unix socket)

var caddyClient = &http.Client{
	Timeout: 30 * time.Second,
	Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", caddySocket)
	}},
}

func caddy(ctx context.Context, method, path string, body any) ([]byte, int, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://caddy"+path, r)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := caddyClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	return b, res.StatusCode, nil
}

type caddyRoute struct {
	ID       string           `json:"@id"`
	Match    []map[string]any `json:"match"`
	Handle   []map[string]any `json:"handle"`
	Terminal bool             `json:"terminal"`
}

// pointRoute makes the component's route send its hostnames to the given container, adding the route if needed.
func pointRoute(ctx context.Context, code, component string, hostnames []string, upstream string) error {
	id := routeID(code, component)
	route := caddyRoute{
		ID:    id,
		Match: []map[string]any{{"host": hostnames}},
		Handle: []map[string]any{{
			"handler":   "reverse_proxy",
			"upstreams": []map[string]string{{"dial": upstream}},
		}},
		Terminal: true,
	}
	return putRoute(ctx, route)
}

// liveUpstreams maps route id -> the container name its traffic goes to. On a local machine the upstream is a port of
// the machine (127.0.0.1:3101), matched to the container holding it.
func liveUpstreams(ctx context.Context) map[string]string {
	b, status, err := caddy(ctx, http.MethodGet, "/config/apps/http/servers/deployer/routes", nil)
	out := map[string]string{}
	if err != nil || status != http.StatusOK {
		return out
	}
	var routes []struct {
		ID     string `json:"@id"`
		Handle []struct {
			Upstreams []struct {
				Dial string `json:"dial"`
			} `json:"upstreams"`
		} `json:"handle"`
	}
	if json.Unmarshal(b, &routes) != nil {
		return out
	}
	var cs []containerInfo
	for _, r := range routes {
		for _, h := range r.Handle {
			for _, u := range h.Upstreams {
				host, port, _ := strings.Cut(u.Dial, ":")
				if host == "127.0.0.1" {
					if cs == nil {
						cs, _ = managedContainers(ctx, "", "")
					}
					host = containerByHostPort(cs, port)
				}
				if host != "" {
					out[r.ID] = host
				}
			}
		}
	}
	return out
}

// ---- meilisearch

func meiliMasterKey() (string, error) {
	b, err := os.ReadFile(meiliEnvFile)
	if err != nil {
		return "", errors.New("Meilisearch isn't set up on this server (run the Meilisearch setup step)")
	}
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, "MEILI_MASTER_KEY="); ok {
			return strings.TrimSpace(v), nil
		}
	}
	return "", errors.New("no master key in " + meiliEnvFile)
}

func meili(ctx context.Context, method, path string, body any) ([]byte, int, error) {
	key, err := meiliMasterKey()
	if err != nil {
		return nil, 0, err
	}
	addr := meiliAddr(ctx)
	if addr == "" {
		return nil, 0, errors.New("the deployer-meili container isn't running")
	}
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://%s%s", addr, path), r)
	req.Header.Set("Authorization", "Bearer "+key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	return b, res.StatusCode, nil
}

type meiliKey struct {
	UID     string   `json:"uid"`
	Key     string   `json:"key"`
	Name    string   `json:"name"`
	Indexes []string `json:"indexes"`
}

func meiliKeyName(code string) string { return "deployer-" + code }

func findMeiliKey(ctx context.Context, code string) (*meiliKey, error) {
	b, status, err := meili(ctx, http.MethodGet, "/keys?limit=1000", nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("listing Meilisearch keys: %d %s", status, string(b))
	}
	var page struct {
		Results []meiliKey `json:"results"`
	}
	if err := json.Unmarshal(b, &page); err != nil {
		return nil, err
	}
	for _, k := range page.Results {
		if k.Name == meiliKeyName(code) {
			return &k, nil
		}
	}
	return nil, nil
}

// tenantSearchKey returns the deployment's own key, creating it if needed. It can only reach its own index and
// can't manage keys, so one deployment can't read another's data.
func tenantSearchKey(ctx context.Context, code, index string, out io.Writer) (string, error) {
	k, err := findMeiliKey(ctx, code)
	if err != nil {
		return "", err
	}
	if k != nil {
		if len(k.Indexes) == 1 && k.Indexes[0] == index {
			fmt.Fprintf(out, "Using the existing search key for index %s\n", index)
			return k.Key, nil
		}
		// Index changed: replace the key rather than widen it.
		if _, _, err := meili(ctx, http.MethodDelete, "/keys/"+k.UID, nil); err != nil {
			return "", err
		}
	}
	b, status, err := meili(ctx, http.MethodPost, "/keys", map[string]any{
		"name":        meiliKeyName(code),
		"description": "app-deployer: " + code,
		"actions":     []string{"search", "documents.*", "indexes.*", "tasks.*", "settings.*", "stats.*", "version"},
		"indexes":     []string{index},
		"expiresAt":   nil,
	})
	if err != nil {
		return "", err
	}
	if status >= 300 {
		return "", fmt.Errorf("creating the search key: %d %s", status, string(b))
	}
	var created meiliKey
	if err := json.Unmarshal(b, &created); err != nil {
		return "", err
	}
	fmt.Fprintf(out, "Created a search key limited to index %s\n", index)
	return created.Key, nil
}

// ---- files

func writeEnvFile(path string, env map[string]string) error {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString("# Written by deployer-agent at each deploy. Edit settings in the dashboard, not here.\n")
	for _, k := range keys {
		b.WriteString(k + "=" + env[k] + "\n")
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func ensureDataDirs(code, component string) error {
	if err := os.MkdirAll(filepath.Join(deploymentsDir, code), 0o755); err != nil {
		return err
	}
	for _, d := range apiDataDirs {
		p := filepath.Join(componentDir(code, component), d)
		if err := os.MkdirAll(p, 0o755); err != nil {
			return err
		}
		if err := os.Chown(p, appUID, appUID); err != nil {
			return err
		}
	}
	return nil
}

// ---- deploy

func deploy(ctx context.Context, s deploySpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	if s.Kind == "spa" {
		return deploySPA(ctx, s, out)
	}
	if isAppKind(s.Kind) {
		return deployApp(ctx, s, out)
	}
	ref := s.Image + ":" + s.Version
	fmt.Fprintf(out, "Deploying %s %s for %s\n", s.Component, s.Version, s.Code)

	if err := ensureDataDirs(s.Code, s.Component); err != nil {
		return fmt.Errorf("creating folders: %w", err)
	}

	env := map[string]string{}
	for k, v := range s.Env {
		env[k] = v
	}
	if s.SearchIndex != nil {
		key, err := tenantSearchKey(ctx, s.Code, *s.SearchIndex, out)
		if err != nil {
			return fmt.Errorf("search key: %w", err)
		}
		env["MEILI_HOST"] = "http://deployer-meili:7700"
		if hostNet() {
			env["MEILI_HOST"] = fmt.Sprintf("http://%s:%d", localMeiliHost, localMeiliPort)
		}
		env["SEARCHKEY"] = key
		env["SEARCH_INDEX_NAME"] = *s.SearchIndex
	}
	// On a local machine each container listens on its own port of the machine (see hostmode.go).
	hostPort := 0
	if hostNet() {
		p, err := freeHostPort(ctx)
		if err != nil {
			return err
		}
		hostPort = p
		env["PORT"] = strconv.Itoa(p)
	}
	envFile := envFilePath(s.Code, s.Component)
	if err := writeEnvFile(envFile, env); err != nil {
		return fmt.Errorf("writing env file: %w", err)
	}
	fmt.Fprintf(out, "Wrote %s (%d values, mode 600)\n", envFile, len(env))

	// Pull with credentials kept in a throwaway docker config, so nothing stays logged in on the server.
	fmt.Fprintf(out, "\n==> Pulling %s\n", ref)
	if err := pull(ctx, ref, s.Registry, out); err != nil {
		return fmt.Errorf("pull failed: %w", err)
	}

	if s.Migrate {
		for _, step := range [][]string{{"db:migrate"}, {"db:seed:all"}} {
			fmt.Fprintf(out, "\n==> %s\n", step[0])
			oneOff := fmt.Sprintf("deployer-%s-%s-%s", s.Code, s.Component, strings.ReplaceAll(step[0], ":", "-"))
			_ = docker(ctx, io.Discard, "rm", "-f", oneOff) // left over from an interrupted deploy
			mctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
			args := append([]string{"run", "--rm"}, networkArgs()...)
			args = append(append(args, "--env-file", envFile, "--name", oneOff, ref, "npx", "sequelize-cli"), step...)
			err := docker(mctx, out, args...)
			cancel()
			if err != nil {
				return fmt.Errorf("%s failed: %w", step[0], err)
			}
		}
	}

	name := fmt.Sprintf("deployer-%s-%s-%d", s.Code, s.Component, time.Now().Unix())
	fmt.Fprintf(out, "\n==> Starting %s\n", name)
	args := append([]string{"run", "-d", "--name", name}, networkArgs()...)
	args = append(args, "--restart", "unless-stopped", "--env-file", envFile,
		"--label", "deployer.managed=1", "--label", "deployer.code="+s.Code, "--label", "deployer.component="+s.Component,
		"--label", "deployer.version="+s.Version)
	if hostPort > 0 {
		args = append(args, "--label", labelHostPort+"="+strconv.Itoa(hostPort))
	}
	for _, d := range apiDataDirs {
		args = append(args, "-v", filepath.Join(componentDir(s.Code, s.Component), d)+":/app/"+d)
	}
	args = append(args, ref)
	if err := docker(ctx, out, args...); err != nil {
		return fmt.Errorf("starting the container: %w", err)
	}

	fmt.Fprintf(out, "Waiting for /healthz to report %s\n", s.Version)
	if err := waitHealthy(ctx, name, s.Version, 3*time.Minute, out); err != nil {
		fmt.Fprintf(out, "\n--- last lines of %s ---\n", name)
		_ = docker(context.Background(), out, "logs", "--tail", "60", name)
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		return fmt.Errorf("%w; the new container was removed and the old one (if any) keeps serving", err)
	}
	if err := checkCustomRoutes(ctx, name, s.Version, out); err != nil {
		fmt.Fprintf(out, "\n--- last lines of %s ---\n", name)
		_ = docker(context.Background(), out, "logs", "--tail", "60", name)
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		return fmt.Errorf("%w; the new container was removed and the old one (if any) keeps serving", err)
	}

	fmt.Fprintf(out, "\n==> Routing %s to %s\n", strings.Join(s.Hostnames, ", "), name)
	upstream := fmt.Sprintf("%s:%d", name, apiPort)
	if hostPort > 0 {
		upstream = fmt.Sprintf("127.0.0.1:%d", hostPort)
	}
	if err := pointRoute(ctx, s.Code, s.Component, s.Hostnames, upstream); err != nil {
		_ = docker(context.Background(), io.Discard, "rm", "-f", name)
		return err
	}
	// Local network access follows before the old container goes; if it can't, the old one keeps serving it.
	if err := lanSync(ctx, s.Code, s.Component, out); err != nil {
		return err
	}

	retireOld(ctx, s.Code, s.Component, name, s.DrainSecs, out)
	fmt.Fprintf(out, "\nDone: %s %s is live.\n", s.Component, s.Version)
	return nil
}

func pull(ctx context.Context, ref string, auth *registryAuth, out io.Writer) error {
	pctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if auth == nil {
		return docker(pctx, out, "pull", ref)
	}
	dir, err := os.MkdirTemp("", "deployer-docker-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	login := exec.CommandContext(pctx, "docker", "--config", dir, "login", auth.Server, "-u", auth.Username, "--password-stdin")
	login.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	login.Stdin = strings.NewReader(auth.Password)
	login.Stdout = out
	login.Stderr = out
	if err := login.Run(); err != nil {
		return fmt.Errorf("registry login: %w", err)
	}
	return docker(pctx, out, "--config", dir, "pull", ref)
}

// Backends up to 0.9.2 load their custom controllers and reports (prints among them) from files they only generate
// from the database a moment later, so a new container starts without them until it's restarted once (the restart
// finds the files the first start made). Read what the backend said at startup, and restart it once, before it gets
// any traffic, if they didn't load.
const customRoutesFailed = "Error loading custom controllers/reports"

func checkCustomRoutes(ctx context.Context, name, version string, out io.Writer) error {
	logs := func(since string) string {
		args := []string{"logs"}
		if since != "" {
			args = append(args, "--since", since)
		}
		// The message goes to the container's stderr, which `docker logs` writes to its own stderr.
		lctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(lctx, "docker", append(args, name)...)
		cmd.WaitDelay = 5 * time.Second
		b, _ := cmd.CombinedOutput()
		return string(b)
	}
	if !strings.Contains(logs(""), customRoutesFailed) {
		return nil
	}
	fmt.Fprintf(out, "\n==> Custom controllers and reports (prints) didn't load at the first start; restarting %s once so they do\n", name)
	since := time.Now().UTC().Format(time.RFC3339)
	if err := docker(ctx, out, "restart", "-t", "20", name); err != nil {
		return fmt.Errorf("restarting it to load the custom controllers: %w", err)
	}
	if err := waitHealthy(ctx, name, version, 3*time.Minute, out); err != nil {
		return fmt.Errorf("after restarting it to load the custom controllers: %w", err)
	}
	if strings.Contains(logs(since), customRoutesFailed) {
		// Then it's one of the client's own controllers that fails to load, not the first start. The rest of the
		// backend works, as it did under pm2, so the deploy goes on; the backend's log has the error.
		fmt.Fprintln(out, "! The custom controllers and reports still didn't load after a restart: one of them is probably broken. The backend's log (and server/custom/tempLog.txt in the container) has the error. Carrying on: the rest of the backend works.")
		return nil
	}
	fmt.Fprintln(out, "Custom controllers and reports loaded.")
	return nil
}

// waitHealthy polls the container's /healthz until it answers 200 with the expected version.
func waitHealthy(ctx context.Context, name, version string, timeout time.Duration, out io.Writer) error {
	deadline := time.Now().Add(timeout)
	last := ""
	for time.Now().Before(deadline) {
		state, _ := dockerOut(ctx, "inspect", "-f", "{{.State.Status}}", name)
		if state == "exited" || state == "dead" {
			return fmt.Errorf("the container stopped during startup")
		}
		if addr := apiAddr(ctx, name); addr != "" {
			hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			req, _ := http.NewRequestWithContext(hctx, http.MethodGet, fmt.Sprintf("http://%s/healthz", addr), nil)
			res, err := http.DefaultClient.Do(req)
			if err == nil {
				b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
				res.Body.Close()
				var h struct {
					Status  string `json:"status"`
					Version string `json:"version"`
				}
				_ = json.Unmarshal(b, &h)
				if res.StatusCode == http.StatusOK {
					if h.Version != "" && h.Version != version {
						cancel()
						return fmt.Errorf("the container reports version %s, expected %s", h.Version, version)
					}
					fmt.Fprintf(out, "Healthy: %s\n", strings.TrimSpace(string(b)))
					cancel()
					return nil
				}
				if s := fmt.Sprintf("%d %s", res.StatusCode, h.Status); s != last {
					fmt.Fprintf(out, "  /healthz: %s\n", s)
					last = s
				}
			}
			cancel()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return fmt.Errorf("not healthy after %s", timeout)
}

// retireOld stops the component's other containers after the drain time and keeps only the newest stopped one,
// for a rollback. Errors here don't fail the deploy: the new version is already live.
func retireOld(ctx context.Context, code, component, keep string, drain int, out io.Writer) {
	all, err := managedContainers(ctx, code, component)
	if err != nil {
		fmt.Fprintf(out, "Couldn't list old containers: %v\n", err)
		return
	}
	var old []containerInfo
	for _, c := range all {
		if c.Name != keep {
			old = append(old, c)
		}
	}
	if len(old) == 0 {
		return
	}
	running := false
	for _, c := range old {
		if c.State == "running" {
			running = true
		}
	}
	if running && drain > 0 {
		fmt.Fprintf(out, "Letting the old container finish open requests (%ds)\n", drain)
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(drain) * time.Second):
		}
	}
	for i, c := range old {
		if i == 0 {
			if c.State == "running" {
				fmt.Fprintf(out, "Stopping %s (kept for a rollback)\n", c.Name)
				_ = docker(ctx, out, "stop", "-t", "20", c.Name)
			}
			continue
		}
		fmt.Fprintf(out, "Removing %s\n", c.Name)
		_ = docker(ctx, io.Discard, "rm", "-f", c.Name)
	}
}

// ---- restart / stop / start

func doComponentAction(ctx context.Context, a componentActionSpec, out io.Writer) error {
	if !reCode.MatchString(a.Code) || !reCode.MatchString(a.Component) {
		return errors.New("bad deployment or component")
	}
	live := actionTarget(ctx, a.Code, a.Component)
	if live == "" {
		return errors.New("no live container for this component; deploy it first")
	}
	switch a.Action {
	case "restart":
		fmt.Fprintf(out, "Restarting %s\n", live)
		return docker(ctx, out, "restart", "-t", "20", live)
	case "stop":
		fmt.Fprintf(out, "Stopping %s\n", live)
		return docker(ctx, out, "stop", "-t", "20", live)
	case "start":
		fmt.Fprintf(out, "Starting %s\n", live)
		return docker(ctx, out, "start", live)
	}
	return fmt.Errorf("unknown action %q", a.Action)
}

// ---- remove

func removeDeploymentFiles(ctx context.Context, r removeSpec, out io.Writer) error {
	if !reCode.MatchString(r.Code) {
		return fmt.Errorf("bad deployment code %q", r.Code)
	}
	if len(r.Components) > 0 {
		return removeAppComponents(ctx, r, out)
	}
	cs, err := managedContainers(ctx, r.Code, "")
	if err != nil {
		return err
	}
	for _, c := range cs {
		fmt.Fprintf(out, "Removing container %s\n", c.Name)
		if err := docker(ctx, io.Discard, "rm", "-f", c.Name); err != nil {
			return err
		}
	}
	// Its local network ports go back to what had them before (nginx's sites).
	if err := lanDisable(ctx, r.Code, out); err != nil {
		return err
	}

	if err := removeDirsRoutes(ctx, r.Code, "", out); err != nil {
		return err
	}
	for id := range liveUpstreams(ctx) {
		if strings.HasPrefix(id, "deployer-"+r.Code+"-") {
			if _, status, err := caddy(ctx, http.MethodDelete, "/id/"+id, nil); err != nil || status >= 300 {
				return fmt.Errorf("removing Caddy route %s failed (%d): %v", id, status, err)
			}
			fmt.Fprintf(out, "Removed Caddy route %s\n", id)
		}
	}
	for name := range internalServers(ctx) {
		if strings.HasPrefix(name, "vecint-"+r.Code+"-") {
			if _, status, err := caddy(ctx, http.MethodDelete, "/config/apps/http/servers/"+name, nil); err != nil || status >= 300 {
				return fmt.Errorf("removing Caddy server %s failed (%d): %v", name, status, err)
			}
			fmt.Fprintf(out, "Removed Caddy server %s\n", name)
		}
	}

	if _, err := meiliMasterKey(); err == nil {
		k, err := findMeiliKey(ctx, r.Code)
		if err != nil {
			fmt.Fprintf(out, "Couldn't read search keys: %v\n", err)
		} else if k != nil {
			if r.DeleteFiles {
				for _, idx := range k.Indexes {
					if reIndex.MatchString(idx) {
						_, _, _ = meili(ctx, http.MethodDelete, "/indexes/"+idx, nil)
						fmt.Fprintf(out, "Deleted search index %s\n", idx)
					}
				}
			}
			_, _, _ = meili(ctx, http.MethodDelete, "/keys/"+k.UID, nil)
			fmt.Fprintln(out, "Deleted its search key")
		}
	}

	if r.DeleteFiles {
		for _, root := range []string{deploymentsDir, frontendsDir} {
			dir := filepath.Join(root, r.Code)
			if filepath.Dir(dir) != root {
				return fmt.Errorf("refusing to delete %s", dir)
			}
			if _, err := os.Stat(dir); err != nil {
				continue
			}
			if err := os.RemoveAll(dir); err != nil {
				return err
			}
			fmt.Fprintf(out, "Deleted %s\n", dir)
		}
	}
	return nil
}

// ---- inventory

func collectDeployments(ctx context.Context) []DeployedContainer {
	cs, _ := managedContainers(ctx, "", "") // none when Docker isn't there; frontends are still listed
	live := liveContainers(ctx, cs)
	var mem map[string]uint64
	if len(cs) > 0 {
		mem = containerMemory(ctx)
	}
	out := make([]DeployedContainer, 0, len(cs))
	for _, c := range cs {
		code, comp := c.Labels["deployer.code"], c.Labels["deployer.component"]
		var m *uint64
		if n, ok := mem[c.Name]; ok && c.State == "running" {
			m = &n
		}
		out = append(out, DeployedContainer{
			MemoryBytes: m,
			Code:        code,
			Component:   comp,
			Container:   c.Name,
			Image:       c.Image,
			Version:     c.Labels["deployer.version"],
			State:       c.State,
			Health:      strPtr(c.Health),
			StartedAt:   strPtr(c.Started),
			Live:        live[code+"/"+comp] == c.Name,
		})
	}
	return append(out, collectFrontends(ctx)...)
}

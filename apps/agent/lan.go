//go:build linux

package main

import (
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

// Local network access (from 0.18.0), for a client that moved from pm2 into containers on a machine at its site.
// Before the move, people on the site's network opened the admin on a port of the machine that nginx served (1000)
// and the admin called pm2's backend on its own port (3015). After it, Caddy takes those same ports: the admin's
// current release and the backend container, so the local addresses keep working, follow every deploy, and don't
// depend on the internet.
//
// The nginx sites that listened on those ports are taken out of sites-enabled (kept in /opt/deployer/lan, never deleted)
// and put back when local access is turned off, as at a switch back to pm2. From 0.23.0 the same goes for a pm2 app
// that serves one of the ports itself (pm2's own static file server for the admin, as on Windows machines without
// nginx): it's stopped, and started again when local access is turned off or the takeover fails.

const lanDir = "/opt/deployer/lan"

type lanAccessSpec struct {
	Code   string `json:"code"`
	Action string `json:"action"` // enable | disable
	// From 0.31.0: the name its state is kept under, for another app's deployment of the client (<code>.<app>), so it
	// doesn't replace the client's VEC ports. Empty: the code.
	Key    string `json:"key"`
	// component key -> port on the machine's network, e.g. {"admin": 1000, "api": 3015}.
	Ports map[string]int `json:"ports"`
	// config.json the admin gets when it's opened on the local network: the backend's local addresses.
	SiteConfig map[string]string `json:"siteConfig"`
}

type lanState struct {
	Ports      map[string]int    `json:"ports"`
	SiteConfig map[string]string `json:"siteConfig"`
	Nginx      []keptSite        `json:"nginx"`
	// pm2 apps stopped so Caddy could have their ports (from 0.23.0).
	Pm2 []keptPm2 `json:"pm2,omitempty"`
}

// keptPm2 is a pm2 app (Linux pm2, or pm2 for Windows under WSL) stopped because it listened on a port local access
// took.
type keptPm2 struct {
	Name    string `json:"name"`
	Port    int    `json:"port"`
	Windows bool   `json:"windows,omitempty"`
}

// keptSite is an nginx site taken out of sites-enabled so Caddy could have its port.
type keptSite struct {
	Enabled string `json:"enabled"`        // its path in sites-enabled
	Link    string `json:"link,omitempty"` // what the symlink pointed at (it's recreated)
	Kept    string `json:"kept,omitempty"` // where the file itself was moved (it wasn't a symlink)
}

// Ports local access may never take: SSH, and what the agent's own services use on a local machine.
func lanPortAllowed(p int) bool {
	switch {
	case p < 1 || p > 65535, p == 22, p == localCaddyPort, p == localMeiliPort, p == 7700, p == frpcAdminPort:
		return false
	case p >= localPortFirst && p <= localPortLast, p >= internalPortFirst && p <= internalPortLast:
		return false
	}
	return true
}

var reLanKey = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}(\.[a-z][a-z0-9-]{1,20})?$`)

// stateKey is the name a deployment's local access is kept under: the code, or <code>.<app> for another app.
func (s lanAccessSpec) stateKey() string {
	if s.Key == "" {
		return s.Code
	}
	return s.Key
}

func (s lanAccessSpec) validate() error {
	if !reCode.MatchString(s.Code) {
		return errors.New("bad code")
	}
	if s.Key != "" && (!reLanKey.MatchString(s.Key) || !strings.HasPrefix(s.Key, s.Code+".")) {
		return errors.New("bad key")
	}
	switch s.Action {
	case "disable":
		return nil
	case "enable":
	default:
		return errors.New("bad action")
	}
	if len(s.Ports) == 0 {
		return errors.New("no ports given")
	}
	seen := map[int]bool{}
	for comp, p := range s.Ports {
		if !reComponentKey.MatchString(comp) {
			return errors.New("bad component")
		}
		if !lanPortAllowed(p) {
			return fmt.Errorf("port %d can't be used for local access", p)
		}
		if seen[p] {
			return fmt.Errorf("port %d is given twice", p)
		}
		seen[p] = true
	}
	for k := range s.SiteConfig {
		if !reEnvKey.MatchString(k) {
			return errors.New("bad config key")
		}
	}
	return nil
}

func lanStatePath(code string) string { return filepath.Join(lanDir, code+".json") }
func lanServer(port int) string       { return "lan" + strconv.Itoa(port) }

func loadLanState(code string) (*lanState, error) {
	b, err := os.ReadFile(lanStatePath(code))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var s lanState
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, fmt.Errorf("reading %s: %w", lanStatePath(code), err)
	}
	return &s, nil
}

func saveLanState(code string, s *lanState) error {
	if err := os.MkdirAll(lanDir, 0o755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	tmp := lanStatePath(code) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, lanStatePath(code))
}

func lanAccess(ctx context.Context, s lanAccessSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	if s.Action == "disable" {
		return lanDisable(ctx, s.stateKey(), out)
	}
	return lanEnable(ctx, s, out)
}

func lanEnable(ctx context.Context, s lanAccessSpec, out io.Writer) error {
	if !hostNet() {
		return errors.New("local network access is only for machines at a client's site (the local Caddy setup step)")
	}
	key := s.stateKey()
	prev, err := loadLanState(key)
	if err != nil {
		return err
	}
	state := &lanState{Ports: s.Ports, SiteConfig: s.SiteConfig}
	if prev != nil {
		state.Nginx = prev.Nginx
		state.Pm2 = prev.Pm2
	}
	// Ports another client's local access already has.
	if others, _ := filepath.Glob(filepath.Join(lanDir, "*.json")); len(others) > 0 {
		for _, f := range others {
			code := strings.TrimSuffix(filepath.Base(f), ".json")
			if code == key {
				continue
			}
			if o, _ := loadLanState(code); o != nil {
				for comp, p := range s.Ports {
					for _, q := range o.Ports {
						if p == q {
							return fmt.Errorf("port %d (%s) is already %s's local access", p, comp, code)
						}
					}
				}
			}
		}
	}

	// Ports this client had before but not now are given up first.
	if prev != nil {
		for comp, p := range prev.Ports {
			if s.Ports[comp] != p {
				removeLanServer(ctx, p, out)
			}
		}
	}

	// 1. nginx sites on these ports leave sites-enabled.
	taken, err := takeNginxSites(ctx, s.Ports, out)
	if err != nil {
		return err
	}
	state.Nginx = append(state.Nginx, taken...)
	var stopped []keptPm2
	undo := func() {
		for _, p := range s.Ports {
			if prev == nil || !containsPort(prev.Ports, p) {
				removeLanServer(context.Background(), p, io.Discard)
			}
		}
		if len(taken) > 0 {
			restoreNginxSites(context.Background(), taken, out)
		}
		startKeptPm2(context.Background(), stopped, out)
	}

	// 1b. pm2 apps that serve one of these ports themselves (pm2's static file server for the admin) are stopped.
	stopped, err = stopPm2OnPorts(ctx, s.Ports, out)
	if err != nil {
		undo()
		return err
	}
	state.Pm2 = append(state.Pm2, stopped...)

	// 2. Each port has to be free (pm2's backend is stopped before this), unless Caddy already serves it for us.
	comps := make([]string, 0, len(s.Ports))
	for comp := range s.Ports {
		comps = append(comps, comp)
	}
	sort.Strings(comps)
	for _, comp := range comps {
		p := s.Ports[comp]
		if lanServerExists(ctx, p) {
			continue
		}
		var err error
		if onWSL() {
			err = freeWinPort(ctx, p, 4*time.Minute, out)
		} else {
			err = waitPortFree(p, 10*time.Second)
		}
		if err != nil {
			undo()
			return err
		}
	}

	// 3. Caddy listens on them.
	for _, comp := range comps {
		if err := putLanServer(ctx, s.Code, comp, s.Ports[comp], state); err != nil {
			undo()
			return err
		}
		fmt.Fprintf(out, "Port %d on this machine's network now serves %s\n", s.Ports[comp], comp)
	}
	// 4. In WSL, Windows' firewall lets the site's network through to them (it's a rule per port, kept until the
	// port is given up). A refusal only means a person opens it.
	for _, comp := range comps {
		openWinFirewall(ctx, s.Ports[comp], out)
	}
	if err := saveLanState(key, state); err != nil {
		undo()
		return err
	}
	if addrs := lanAddresses(); len(addrs) > 0 {
		fmt.Fprintf(out, "This machine's local addresses: %s\n", strings.Join(addrs, ", "))
	}
	return nil
}

func containsPort(m map[string]int, p int) bool {
	for _, q := range m {
		if q == p {
			return true
		}
	}
	return false
}

// lanDisable gives up the ports kept under key (a client's code, or <code>.<app> for another app's deployment).
func lanDisable(ctx context.Context, key string, out io.Writer) error {
	state, err := loadLanState(key)
	if err != nil {
		return err
	}
	if state == nil {
		fmt.Fprintln(out, "Local network access wasn't on; nothing to undo")
		return nil
	}
	for _, p := range state.Ports {
		removeLanServer(ctx, p, out)
	}
	if len(state.Nginx) > 0 {
		if err := restoreNginxSites(ctx, state.Nginx, out); err != nil {
			return err
		}
	}
	startKeptPm2(ctx, state.Pm2, out)
	if err := os.Remove(lanStatePath(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// lanSync points the local-network port of a component at what its main route now serves. Deploys call it after
// moving the main route, so local access follows every release.
func lanSync(ctx context.Context, code, component string, out io.Writer) error {
	// The client's own state, then its other apps' (<code>.<app>).
	keys := []string{code}
	if more, _ := filepath.Glob(filepath.Join(lanDir, code+".*.json")); len(more) > 0 {
		for _, f := range more {
			keys = append(keys, strings.TrimSuffix(filepath.Base(f), ".json"))
		}
	}
	var state *lanState
	p, ok := 0, false
	for _, k := range keys {
		st, err := loadLanState(k)
		if err != nil {
			return err
		}
		if st == nil {
			continue
		}
		if p, ok = st.Ports[component]; ok {
			state = st
			break
		}
	}
	if !ok {
		return nil
	}
	if err := putLanServer(ctx, code, component, p, state); err != nil {
		return fmt.Errorf("the new version is live, but local network access (port %d) couldn't follow it: %w", p, err)
	}
	fmt.Fprintf(out, "Port %d on the local network serves it too\n", p)
	return nil
}

// putLanServer makes (or replaces) Caddy's server on one port: the component's main route, without its hostnames.
// An admin opened there gets config.lan.json as its config.json, with the backend's local addresses.
func putLanServer(ctx context.Context, code, component string, port int, state *lanState) error {
	b, status, err := caddy(ctx, http.MethodGet, "/id/"+routeID(code, component), nil)
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	if status != http.StatusOK {
		// Another app's service without hostnames: its internal server's route (the live container) instead.
		b, status, err = caddy(ctx, http.MethodGet, "/config/apps/http/servers/"+internalServer(code, component)+"/routes/0", nil)
		if err != nil {
			return fmt.Errorf("caddy admin API: %w", err)
		}
	}
	if status != http.StatusOK {
		return fmt.Errorf("%s isn't deployed on this machine yet, so there's nothing to serve on port %d", component, port)
	}
	var route map[string]any
	if err := json.Unmarshal(b, &route); err != nil {
		return err
	}
	delete(route, "@id") // ids are unique across Caddy's config
	delete(route, "match")

	if root := spaRootOf(route); root != "" {
		// The release folder as the agent sees it; Caddy sees /opt/deployer/frontends as /srv/frontends.
		rel, err := filepath.Rel(caddyFrontendsDir, root)
		if err != nil || strings.HasPrefix(rel, "..") {
			return fmt.Errorf("unexpected release folder %s", root)
		}
		cfg := state.SiteConfig
		if cfg == nil {
			cfg = map[string]string{}
		}
		cb, _ := json.MarshalIndent(cfg, "", "  ")
		if err := os.WriteFile(filepath.Join(frontendsDir, rel, "config.lan.json"), append(cb, '\n'), 0o644); err != nil {
			return err
		}
		h := route["handle"].([]any)[0].(map[string]any)
		subs, _ := h["routes"].([]any)
		if len(subs) == 0 {
			return errors.New("unexpected shape of the admin's route")
		}
		lanConfig := map[string]any{
			"match": []map[string]any{{"path": []string{"/config.json"}}},
			"handle": []map[string]any{
				{"handler": "rewrite", "uri": "/config.lan.json"},
				{"handler": "headers", "response": map[string]any{"set": map[string][]string{"Cache-Control": {"no-cache"}}}},
			},
		}
		// After setting the root (the first sub-route), before the file lookup.
		h["routes"] = append([]any{subs[0], lanConfig}, subs[1:]...)
	}

	server := map[string]any{
		"listen":          []string{":" + strconv.Itoa(port)},
		"automatic_https": map[string]any{"disable": true},
		"routes":          []any{route},
	}
	b, status, err = caddy(ctx, http.MethodPost, "/config/apps/http/servers/"+lanServer(port), server)
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	if status >= 300 {
		return fmt.Errorf("caddy couldn't listen on port %d (%d): %s%s", port, status, strings.TrimSpace(string(b)), portHolders(port))
	}
	return nil
}

// stopPm2OnPorts stops the online pm2 apps (Linux pm2, and pm2 for Windows under WSL) that listen on any of the ports,
// with pm2 save so they stay stopped after a restart, and returns them so they can be started again. Apps Caddy
// already serves the port for are left alone (a second enable).
func stopPm2OnPorts(ctx context.Context, ports map[string]int, out io.Writer) ([]keptPm2, error) {
	want := map[int]bool{}
	for _, p := range ports {
		if !lanServerExists(ctx, p) {
			want[p] = true
		}
	}
	if len(want) == 0 {
		return nil, nil
	}
	procs, _ := collectPm2(ctx)
	var stopped []keptPm2
	for _, p := range procs {
		if p.Port == nil || !want[*p.Port] || p.Status != "online" {
			continue
		}
		fmt.Fprintf(out, "pm2 app %s listens on port %d; stopping it so Caddy can take the port\n", p.Name, *p.Port)
		if err := pm2Action(ctx, pm2ActionSpec{Pm2Name: p.Name, Action: "stop"}, out); err != nil {
			startKeptPm2(context.Background(), stopped, out)
			return nil, err
		}
		stopped = append(stopped, keptPm2{Name: p.Name, Port: *p.Port, Windows: p.Windows})
	}
	return stopped, nil
}

// startKeptPm2 starts the pm2 apps local access stopped, after Caddy has let go of their ports. A failure is reported
// and the rest are still started.
func startKeptPm2(ctx context.Context, apps []keptPm2, out io.Writer) {
	for _, a := range apps {
		if err := pm2Action(ctx, pm2ActionSpec{Pm2Name: a.Name, Action: "start"}, out); err != nil {
			fmt.Fprintf(out, "! Couldn't start pm2 app %s again (port %d): %v\n", a.Name, a.Port, err)
		}
	}
}

// spaRootOf is a static frontend's release folder (as Caddy sees it), or "" for a backend's route.
func spaRootOf(route map[string]any) string {
	hs, _ := route["handle"].([]any)
	for _, h := range hs {
		hm, _ := h.(map[string]any)
		subs, _ := hm["routes"].([]any)
		for _, sr := range subs {
			srm, _ := sr.(map[string]any)
			inner, _ := srm["handle"].([]any)
			for _, ih := range inner {
				ihm, _ := ih.(map[string]any)
				if ihm["handler"] == "vars" {
					if root, ok := ihm["root"].(string); ok {
						return root
					}
				}
			}
		}
	}
	return ""
}

// lanServerExists: Caddy answers a missing key with 200 and `null`, not 404, so the body is what tells.
func lanServerExists(ctx context.Context, port int) bool {
	b, status, err := caddy(ctx, http.MethodGet, "/config/apps/http/servers/"+lanServer(port), nil)
	body := strings.TrimSpace(string(b))
	return err == nil && status == http.StatusOK && body != "" && body != "null"
}

func removeLanServer(ctx context.Context, port int, out io.Writer) {
	if !lanServerExists(ctx, port) {
		return
	}
	if _, status, err := caddy(ctx, http.MethodDelete, "/config/apps/http/servers/"+lanServer(port), nil); err != nil || status >= 300 {
		fmt.Fprintf(out, "! Couldn't stop Caddy listening on port %d (%d): %v\n", port, status, err)
		return
	}
	fmt.Fprintf(out, "Caddy no longer listens on port %d\n", port)
	closeWinFirewall(ctx, port, out)
}

// waitPortFree waits for whatever listened on the port to let go (nginx's old workers after a reload). It tries to
// bind the port the way Caddy will (every address, IPv4 and IPv6): connecting to 127.0.0.1 misses a listener on the
// IPv6 side only (nginx's `listen [::]:1000` is IPv6-only) or on one address of the machine.
func waitPortFree(port int, wait time.Duration) error {
	deadline := time.Now().Add(wait)
	for {
		err := canBind(port)
		if err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("port %d can't be taken over (%v).%s", port, err, portDiagnosis(port))
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// canBind binds the port on every address (IPv4 and IPv6), as Caddy will; the error says why not.
func canBind(port int) error {
	l, err := net.Listen("tcp", ":"+strconv.Itoa(port))
	if err != nil {
		return err
	}
	l.Close()
	return nil
}

// portDiagnosis says what holds the port, for an error message: listeners in Linux (ss, with the program's name),
// IPv4 and IPv6 tried apart, and in WSL Windows' listeners (IPv4 and IPv6) and reserved port ranges.
func portDiagnosis(port int) string {
	ps := strconv.Itoa(port)
	var lines []string
	who, _ := run(context.Background(), 5*time.Second, "ss", "-ltnpH", "sport = :"+ps)
	if s := strings.TrimSpace(string(who)); s != "" {
		lines = append(lines, "Listening in Linux:\n"+s)
	}
	for _, try := range [][2]string{{"tcp4", "0.0.0.0:" + ps}, {"tcp6", "[::]:" + ps}} {
		res := "free"
		if l, err := net.Listen(try[0], try[1]); err != nil {
			res = err.Error()
		} else {
			l.Close()
		}
		lines = append(lines, fmt.Sprintf("Binding %s: %s", try[1], res))
	}
	if onWSL() {
		ctx := context.Background()
		if socks, err := winPortSockets(ctx, port); err != nil {
			lines = append(lines, "Windows' sockets couldn't be listed: "+err.Error())
		} else if len(socks) == 0 {
			lines = append(lines, "Windows has no socket on it")
		} else {
			w := []string{}
			for i, s := range socks {
				if i == 20 {
					w = append(w, fmt.Sprintf("… and %d more", len(socks)-20))
					break
				}
				w = append(w, fmt.Sprintf("%s %s → %s (process %d%s)", s.State, s.Local, s.Remote, s.Pid, winProcessName(ctx, s.Pid)))
			}
			lines = append(lines, "On Windows:\n"+strings.Join(w, "\n"))
		}
		if r := winExcludedRanges(ctx, port); r != "" {
			lines = append(lines, "Windows reserves it: "+r)
		}
	}
	return "\n" + strings.Join(lines, "\n")
}

// portHolders says what listens on the port, from ss (with the program's name), for an error message.
func portHolders(port int) string {
	who, _ := run(context.Background(), 5*time.Second, "ss", "-ltnpH", "sport = :"+strconv.Itoa(port))
	s := strings.TrimSpace(string(who))
	if onWSL() {
		if w := winPortHolders(context.Background(), port); w != "" {
			s = strings.TrimSpace(s + "\n" + w)
		}
	}
	if s != "" {
		return " Listening there now:\n" + s
	}
	return ""
}

// listenPort is the port of an nginx listen directive: "1000", "1000 default_server", "[::]:1000", "0.0.0.0:1000 ssl".
func listenPort(listen string) int {
	f := strings.Fields(listen)
	if len(f) == 0 {
		return 0
	}
	addr := f[0]
	if i := strings.LastIndex(addr, ":"); i >= 0 {
		addr = addr[i+1:]
	}
	p, err := strconv.Atoi(addr)
	if err != nil {
		if strings.Contains(f[0], ".") || strings.HasPrefix(f[0], "[") {
			return 80 // an address alone listens on 80
		}
		return 0
	}
	return p
}

// takeNginxSites takes the enabled nginx sites that listen on any of the ports out of sites-enabled and reloads
// nginx. A site that also listens on another port, or one in conf.d, is left for a person: it would take more down.
func takeNginxSites(ctx context.Context, ports map[string]int, out io.Writer) ([]keptSite, error) {
	want := map[int]bool{}
	for _, p := range ports {
		want[p] = true
	}
	sites, _ := collectNginx()
	files := map[string]bool{}
	for _, site := range sites {
		hit, other := false, false
		for _, l := range site.Listen {
			if want[listenPort(l)] {
				hit = true
			} else {
				other = true
			}
		}
		if !hit {
			continue
		}
		if !strings.HasPrefix(site.File, "/etc/nginx/sites-enabled/") {
			return nil, fmt.Errorf("nginx's %s listens on a port local access needs; take that out by hand, then try again", site.File)
		}
		if other {
			return nil, fmt.Errorf("nginx's %s also listens on ports local access doesn't take (%s); split it or change it by hand first", site.File, strings.Join(site.Listen, ", "))
		}
		files[site.File] = true
	}
	if len(files) == 0 {
		return nil, nil
	}
	keepDir := filepath.Join(lanDir, "nginx")
	if err := os.MkdirAll(keepDir, 0o755); err != nil {
		return nil, err
	}
	var taken []keptSite
	for f := range files {
		k := keptSite{Enabled: f}
		fi, err := os.Lstat(f)
		if err != nil {
			continue
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			if k.Link, err = os.Readlink(f); err != nil {
				restoreNginxSites(context.Background(), taken, io.Discard)
				return nil, err
			}
			err = os.Remove(f)
		} else {
			k.Kept = filepath.Join(keepDir, filepath.Base(f)+"."+strconv.FormatInt(time.Now().Unix(), 10))
			err = os.Rename(f, k.Kept)
		}
		if err != nil {
			restoreNginxSites(context.Background(), taken, io.Discard)
			return nil, err
		}
		taken = append(taken, k)
		fmt.Fprintf(out, "Took nginx site %s out of sites-enabled (kept, and put back when local access is turned off)\n", f)
	}
	if err := reloadNginx(ctx, out); err != nil {
		restoreNginxSites(context.Background(), taken, io.Discard)
		_ = reloadNginx(context.Background(), io.Discard)
		return nil, err
	}
	return taken, nil
}

func restoreNginxSites(ctx context.Context, sites []keptSite, out io.Writer) error {
	for _, k := range sites {
		if _, err := os.Lstat(k.Enabled); err == nil {
			fmt.Fprintf(out, "%s is back in sites-enabled already; left as it is\n", k.Enabled)
			continue
		}
		var err error
		if k.Link != "" {
			err = os.Symlink(k.Link, k.Enabled)
		} else if k.Kept != "" {
			err = os.Rename(k.Kept, k.Enabled)
		}
		if err != nil {
			return fmt.Errorf("putting nginx site %s back: %w", k.Enabled, err)
		}
		fmt.Fprintf(out, "Put nginx site %s back\n", k.Enabled)
	}
	return reloadNginx(ctx, out)
}

func reloadNginx(ctx context.Context, out io.Writer) error {
	if b, err := run(ctx, 30*time.Second, "nginx", "-t"); err != nil {
		return fmt.Errorf("nginx's config check failed, so nginx wasn't reloaded: %v: %s", err, strings.TrimSpace(string(b)))
	}
	if b, err := run(ctx, 30*time.Second, "systemctl", "reload", "nginx"); err != nil {
		return fmt.Errorf("reloading nginx: %v: %s", err, strings.TrimSpace(string(b)))
	}
	fmt.Fprintln(out, "Reloaded nginx")
	return nil
}

// lanAddresses are this machine's private IPv4 addresses on its real network cards (not Docker's or the loopback).
func lanAddresses() []string {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []string
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		n := i.Name
		if n == "docker0" || strings.HasPrefix(n, "br-") || strings.HasPrefix(n, "veth") || strings.HasPrefix(n, "tailscale") || strings.HasPrefix(n, "zt") {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			if ip4 := ipn.IP.To4(); ip4 != nil && ip4.IsPrivate() {
				out = append(out, ip4.String())
			}
		}
	}
	sort.Strings(out)
	return out
}

// ---- the machine's name on the site's network (from 0.19.0)

// LocalName is the machine's hostname and whether <hostname>.local is answered on its network (avahi runs).
type LocalName struct {
	Hostname string `json:"hostname"`
	MDNS     bool   `json:"mdns"`
}

func collectLocalName(ctx context.Context) *LocalName {
	h, err := os.Hostname()
	if err != nil {
		return nil
	}
	active, _ := run(ctx, 5*time.Second, "systemctl", "is-active", "avahi-daemon")
	return &LocalName{Hostname: h, MDNS: strings.TrimSpace(string(active)) == "active"}
}

type localNameSpec struct {
	Name string `json:"name"`
}

var reMachineName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// setLocalName renames the machine (if the name differs) and makes sure avahi answers <name>.local.
func setLocalName(ctx context.Context, s localNameSpec, out io.Writer) error {
	if !reMachineName.MatchString(s.Name) {
		return errors.New("a name is lowercase letters, digits and hyphens (not first or last), at most 63")
	}
	if isWSL() {
		return errors.New("this machine runs in WSL: its name is Windows' computer name, which Windows answers as <name>.local itself. Rename the computer in Windows' settings instead")
	}
	script, err := setupScripts.ReadFile("setup/localname.sh")
	if err != nil {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, "bash", "-s")
	cmd.WaitDelay = 10 * time.Second
	cmd.Stdin = strings.NewReader(string(script))
	cmd.Stdout = out
	cmd.Stderr = out
	cmd.Dir = "/"
	cmd.Env = append(os.Environ(), "VEC_NAME="+s.Name, "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	return cmd.Run()
}

//go:build linux

package main

// The frp tunnel for local servers (machines at a client's site, behind their router). One frpc, run by systemd as
// deployer-tunnel, publishes every name the dashboard has for this server: https://<name>.remote.varion.one to the front
// end's port and https://<name>api.remote.varion.one to the backend's. Only an outbound connection to frps is made.
//
// frpc comes from frp's own GitHub release, at the version the dashboard pins, and the downloaded archive must match
// the sha256 frp publishes for it (the dashboard passes it along). Tunnels set up by hand before (vec-core-admin/tunnel: systemd units varion-tunnel-<name>) are listed in
// the inventory, and applyTunnel can take them over: it stops the old unit and publishes the same names itself.

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	frpcPath       = "/usr/local/lib/deployer-agent/frpc"
	frpcConf       = "/etc/deployer-agent/frpc.toml"
	frpcAdminFile  = "/etc/deployer-agent/frpc-admin" // password for frpc's status page, which listens on 127.0.0.1 only
	frpcAdminPort  = 7400
	tunnelUnit     = "deployer-tunnel"
	tunnelUnitFile = "/etc/systemd/system/deployer-tunnel.service"
)

type tunnelProxy struct {
	Name      string `json:"name"`
	Subdomain string `json:"subdomain"`
	LocalPort int    `json:"localPort"`
}

type applyTunnelSpec struct {
	FrpcVersion string        `json:"frpcVersion"`
	Sha256      string        `json:"sha256"`
	Server      string        `json:"server"`
	ServerPort  int           `json:"serverPort"`
	Token       string        `json:"token"`
	Proxies     []tunnelProxy `json:"proxies"`
	Adopt       []string      `json:"adopt"`
}

type TunnelProxyStatus struct {
	Name       string `json:"name"`
	Status     string `json:"status"`
	Error      string `json:"error"`
	LocalAddr  string `json:"localAddr"`
	RemoteAddr string `json:"remoteAddr"`
}

type LegacyTunnel struct {
	Unit         string `json:"unit"`
	Name         string `json:"name"`
	FrontendPort *int   `json:"frontendPort"`
	BackendPort  *int   `json:"backendPort"`
	Active       bool   `json:"active"`
	// Windows: a VarionTunnel-<name> scheduled task on Windows (see wintunnel.go); Unit is the task's name.
	Windows bool `json:"windows,omitempty"`
}

type TunnelStatus struct {
	FrpcVersion *string             `json:"frpcVersion"`
	Active      bool                `json:"active"`
	Error       *string             `json:"error"`
	Proxies     []TunnelProxyStatus `json:"proxies"`
	Legacy      []LegacyTunnel      `json:"legacy"`
}

var (
	reProxyName  = regexp.MustCompile(`^[a-z0-9-]{1,70}$`)
	reSubdomain  = regexp.MustCompile(`^[a-z0-9-]{1,63}$`)
	reHost       = regexp.MustCompile(`^[a-z0-9.-]+$`)
	reLegacyUnit = regexp.MustCompile(`^varion-tunnel-[a-z0-9-]{1,60}$`)
	reFrpVersion = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
)

// ---- applying

func applyTunnel(ctx context.Context, s applyTunnelSpec, out io.Writer) error {
	for _, p := range s.Proxies {
		if !reProxyName.MatchString(p.Name) || !reSubdomain.MatchString(p.Subdomain) || p.LocalPort < 1 || p.LocalPort > 65535 {
			return fmt.Errorf("invalid proxy %q", p.Name)
		}
	}
	for _, u := range s.Adopt {
		if !reLegacyUnit.MatchString(u) && !reWinTunnelTask.MatchString(u) {
			return fmt.Errorf("invalid unit %q", u)
		}
	}

	if len(s.Proxies) == 0 {
		fmt.Fprintln(out, "No names left for this server: stopping and removing deployer-tunnel.")
		_, _ = run(ctx, 30*time.Second, "systemctl", "disable", "--now", tunnelUnit)
		_ = os.Remove(tunnelUnitFile)
		_ = os.Remove(frpcConf)
		_, _ = run(ctx, 30*time.Second, "systemctl", "daemon-reload")
		return nil
	}

	if !reHost.MatchString(s.Server) || s.ServerPort < 1 || s.ServerPort > 65535 {
		return errors.New("invalid tunnel server")
	}
	if s.Token == "" || strings.ContainsAny(s.Token, "\"\\\n\r\t") {
		return errors.New("the tunnel token is empty or has characters that can't go in frpc's config")
	}
	if err := ensureFrpc(ctx, s.FrpcVersion, s.Sha256, out); err != nil {
		return err
	}
	pass, err := frpcAdminPassword()
	if err != nil {
		return err
	}

	for _, u := range s.Adopt {
		var extra []string
		var err error
		if reWinTunnelTask.MatchString(u) {
			extra, err = windowsLegacyExtra(ctx, u)
		} else {
			extra, err = legacyExtraProxies(u)
		}
		if err != nil {
			return fmt.Errorf("couldn't check what %s publishes, so it wasn't taken over: %w", u, err)
		}
		if len(extra) > 0 {
			return fmt.Errorf("%s also publishes %s, which the agent's tunnel wouldn't keep (it could be how this machine is reached remotely). Nothing was changed", u, strings.Join(extra, ", "))
		}
	}
	for _, u := range s.Adopt {
		if reWinTunnelTask.MatchString(u) {
			fmt.Fprintf(out, "Taking over Windows' scheduled task %s: stopping and disabling it, not deleting it (its names move to deployer-tunnel).\n", u)
			if err := stopWindowsTunnel(ctx, u); err != nil {
				return fmt.Errorf("couldn't stop %s: %w", u, err)
			}
			fmt.Fprintf(out, "To go back to it later: remove the name here, then on Windows run Enable-ScheduledTask %s and Start-ScheduledTask %s.\n", u, u)
			continue
		}
		fmt.Fprintf(out, "Taking over %s: stopping and disabling it (its names move to deployer-tunnel).\n", u)
		if _, err := run(ctx, 60*time.Second, "systemctl", "disable", "--now", u); err != nil {
			return fmt.Errorf("couldn't stop %s: %w", u, err)
		}
	}

	if err := writeFileAtomic(frpcConf, []byte(frpcConfig(s, pass)), 0o600); err != nil {
		return err
	}
	unit := `[Unit]
Description=Deployer tunnel (frpc, managed by deployer-agent)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=` + frpcPath + ` -c ` + frpcConf + `
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`
	if err := writeFileAtomic(tunnelUnitFile, []byte(unit), 0o644); err != nil {
		return err
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", tunnelUnit}, {"restart", tunnelUnit}} {
		if _, err := run(ctx, 60*time.Second, "systemctl", args...); err != nil {
			return fmt.Errorf("systemctl %s: %w", strings.Join(args, " "), err)
		}
	}
	fmt.Fprintf(out, "deployer-tunnel started with %d name(s). Waiting for the tunnel server to accept them…\n", len(s.Proxies))

	// frpc reports each proxy as running once frps has accepted it; a taken name or a wrong token shows as an error.
	deadline := time.Now().Add(30 * time.Second)
	for {
		proxies, err := frpcProxies(ctx)
		if err == nil && len(proxies) >= len(s.Proxies) {
			done, failed := 0, 0
			for _, p := range proxies {
				if p.Status == "running" {
					done++
				} else if p.Error != "" {
					failed++
				}
			}
			if done+failed == len(proxies) {
				for _, p := range proxies {
					if p.Status == "running" {
						fmt.Fprintf(out, "  %s: running (https://%s -> %s)\n", p.Name, p.RemoteAddr, p.LocalAddr)
					} else {
						fmt.Fprintf(out, "  %s: %s %s\n", p.Name, p.Status, p.Error)
					}
				}
				if failed > 0 {
					return fmt.Errorf("%d of %d names weren't accepted by the tunnel server", failed, len(proxies))
				}
				return nil
			}
		}
		if time.Now().After(deadline) {
			if err != nil {
				return fmt.Errorf("frpc didn't come up: %w (journalctl -u deployer-tunnel shows why)", err)
			}
			return errors.New("the tunnel server didn't accept the names within 30 s (journalctl -u deployer-tunnel shows why)")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

func frpcConfig(s applyTunnelSpec, adminPass string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Written by deployer-agent from the dashboard. Changes here are overwritten.\n")
	fmt.Fprintf(&b, "serverAddr = %q\nserverPort = %d\n", s.Server, s.ServerPort)
	fmt.Fprintf(&b, "auth.method = \"token\"\nauth.token = \"%s\"\n", s.Token)
	b.WriteString("loginFailExit = false\nlog.to = \"console\"\nlog.level = \"info\"\n\n")
	b.WriteString("# Pre-opened work connections and fast heartbeats keep a brief network drop from reaching users as a 502.\n")
	b.WriteString("transport.tcpMux = true\ntransport.poolCount = 8\ntransport.heartbeatInterval = 10\ntransport.heartbeatTimeout = 30\n\n")
	b.WriteString("# Status page for deployer-agent, on this machine only.\n")
	fmt.Fprintf(&b, "webServer.addr = \"127.0.0.1\"\nwebServer.port = %d\nwebServer.user = \"vec\"\nwebServer.password = \"%s\"\n", frpcAdminPort, adminPass)
	for _, p := range s.Proxies {
		fmt.Fprintf(&b, "\n[[proxies]]\nname = %q\ntype = \"http\"\nlocalIP = %q\nlocalPort = %d\nsubdomain = %q\n", p.Name, localTarget(p.LocalPort), p.LocalPort, p.Subdomain)
	}
	return b.String()
}

// ensureFrpc installs the asked-for frpc version unless it's already there: frp's release archive for this
// architecture from GitHub, checked against the sha256 frp publishes for it, then frpc taken out of it.
func ensureFrpc(ctx context.Context, version, wantSha string, out io.Writer) error {
	if !reFrpVersion.MatchString(version) || len(wantSha) != 64 {
		return errors.New("frpc needs a version and a sha256")
	}
	if frpcVersion(ctx) == version {
		return nil
	}
	name := fmt.Sprintf("frp_%s_linux_%s", version, runtime.GOARCH)
	url := fmt.Sprintf("https://github.com/fatedier/frp/releases/download/v%s/%s.tar.gz", version, name)
	fmt.Fprintf(out, "Installing frpc %s from %s\n", version, url)
	var buf bytes.Buffer
	if _, err := download(ctx, url, &buf, 64<<20, out); err != nil {
		return fmt.Errorf("couldn't download frp (does this site reach github.com?): %w", err)
	}
	archive := buf.Bytes()
	sum := sha256.Sum256(archive)
	if got := hex.EncodeToString(sum[:]); !strings.EqualFold(got, wantSha) {
		return fmt.Errorf("downloaded frp archive doesn't match: sha256 %s, expected %s", got, wantSha)
	}
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return fmt.Errorf("frpc isn't in %s.tar.gz", name)
		}
		if err != nil {
			return err
		}
		if h.Name != name+"/frpc" {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(frpcPath), 0o755); err != nil {
			return err
		}
		tmp := frpcPath + ".new"
		f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
		if err != nil {
			return err
		}
		_, err = io.Copy(f, io.LimitReader(tr, 128<<20))
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			err = os.Rename(tmp, frpcPath)
		}
		if err != nil {
			os.Remove(tmp)
			return err
		}
		break
	}
	frpcVer = cachedVersion{}
	if v := frpcVersion(ctx); v != version {
		return fmt.Errorf("installed frpc reports version %q, expected %q", v, version)
	}
	fmt.Fprintf(out, "frpc %s installed\n", version)
	return nil
}

func frpcAdminPassword() (string, error) {
	if b, err := os.ReadFile(frpcAdminFile); err == nil && len(strings.TrimSpace(string(b))) >= 16 {
		return strings.TrimSpace(string(b)), nil
	}
	buf := make([]byte, 18)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	pass := hex.EncodeToString(buf)
	if err := os.MkdirAll(filepath.Dir(frpcAdminFile), 0o700); err != nil {
		return "", err
	}
	return pass, writeFileAtomic(frpcAdminFile, []byte(pass+"\n"), 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// ---- reporting

type cachedVersion struct {
	mtime time.Time
	v     string
}

var frpcVer cachedVersion

// frpcVersion is the installed frpc's version, "" when there is none. Asked again only when the binary changes.
func frpcVersion(ctx context.Context) string {
	st, err := os.Stat(frpcPath)
	if err != nil {
		return ""
	}
	if st.ModTime().Equal(frpcVer.mtime) {
		return frpcVer.v
	}
	out, err := run(ctx, 10*time.Second, frpcPath, "-v")
	if err != nil {
		return ""
	}
	frpcVer = cachedVersion{st.ModTime(), strings.TrimSpace(string(out))}
	return frpcVer.v
}

// frpcProxies reads frpc's status page: each published name and whether frps accepted it.
func frpcProxies(ctx context.Context) ([]TunnelProxyStatus, error) {
	b, err := os.ReadFile(frpcAdminFile)
	if err != nil {
		return nil, err
	}
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(rctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/api/status", frpcAdminPort), nil)
	req.SetBasicAuth("vec", strings.TrimSpace(string(b)))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("frpc status page: %s", res.Status)
	}
	var byType map[string][]struct {
		Name       string `json:"name"`
		Status     string `json:"status"`
		Err        string `json:"err"`
		LocalAddr  string `json:"local_addr"`
		RemoteAddr string `json:"remote_addr"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&byType); err != nil {
		return nil, err
	}
	out := []TunnelProxyStatus{}
	for _, list := range byType {
		for _, p := range list {
			out = append(out, TunnelProxyStatus{Name: p.Name, Status: p.Status, Error: p.Err, LocalAddr: p.LocalAddr, RemoteAddr: p.RemoteAddr})
		}
	}
	return out, nil
}

// collectTunnel reports deployer-tunnel and any hand-installed tunnels. Nil on a server with neither (the droplets).
func collectTunnel(ctx context.Context) *TunnelStatus {
	legacy := legacyTunnels(ctx)
	_, unitErr := os.Stat(tunnelUnitFile)
	if unitErr != nil && len(legacy) == 0 {
		return nil
	}
	st := &TunnelStatus{Proxies: []TunnelProxyStatus{}, Legacy: legacy}
	if v := frpcVersion(ctx); v != "" {
		st.FrpcVersion = &v
	}
	if unitErr == nil {
		refreshWSLTargets(ctx)
		st.Active = unitActive(ctx, tunnelUnit)
		if st.Active {
			if p, err := frpcProxies(ctx); err == nil {
				st.Proxies = p
			} else {
				st.Error = strPtr("frpc's status page didn't answer: " + err.Error())
			}
		} else {
			st.Error = strPtr("deployer-tunnel isn't running (journalctl -u deployer-tunnel shows why)")
		}
	}
	return st
}

func unitActive(ctx context.Context, unit string) bool {
	out, _ := run(ctx, 10*time.Second, "systemctl", "is-active", unit)
	return strings.TrimSpace(string(out)) == "active"
}

var (
	reExecConfig = regexp.MustCompile(`-c\s+(\S+)`)
	reTomlKV     = regexp.MustCompile(`^\s*([A-Za-z.]+)\s*=\s*"?([^"#]*?)"?\s*(#.*)?$`)
)

// legacyTunnels finds varion-tunnel-<name> units from vec-core-admin/tunnel/install.sh and reads their names and ports
// from the frpc config each one runs.
func legacyTunnels(ctx context.Context) []LegacyTunnel {
	units, _ := filepath.Glob("/etc/systemd/system/varion-tunnel-*.service")
	out := []LegacyTunnel{}
	for _, path := range units {
		unit := strings.TrimSuffix(filepath.Base(path), ".service")
		if !reLegacyUnit.MatchString(unit) {
			continue
		}
		t := LegacyTunnel{Unit: unit, Name: strings.TrimPrefix(unit, "varion-tunnel-"), Active: unitActive(ctx, unit)}
		if b, err := os.ReadFile(path); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				if strings.HasPrefix(strings.TrimSpace(line), "ExecStart=") {
					if m := reExecConfig.FindStringSubmatch(line); m != nil {
						t.FrontendPort, t.BackendPort = legacyPorts(m[1], t.Name)
					}
				}
			}
		}
		out = append(out, t)
	}
	return append(out, windowsLegacyTunnels(ctx)...)
}

// legacyPorts reads the local ports of <name> (front end) and <name>api (backend) from an frpc.toml.
func legacyPorts(path, name string) (front, back *int) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	var sub string
	var port *int
	flush := func() {
		if port == nil {
			return
		}
		switch sub {
		case name:
			front = port
		case name + "api":
			back = port
		}
	}
	s := bufio.NewScanner(f)
	for s.Scan() {
		line := s.Text()
		if strings.TrimSpace(line) == "[[proxies]]" {
			flush()
			sub, port = "", nil
			continue
		}
		m := reTomlKV.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		switch m[1] {
		case "subdomain":
			sub = strings.TrimSpace(m[2])
		case "localPort":
			if n, err := strconv.Atoi(strings.TrimSpace(m[2])); err == nil {
				port = &n
			}
		}
	}
	flush()
	return front, back
}

// localTarget is the address frpc reaches an app on. Normally 127.0.0.1. Inside WSL on Windows with WSL's default (NAT)
// networking, apps run by Windows itself (pm2 on Windows) aren't on WSL's 127.0.0.1 but on the Windows host, which is
// WSL's default gateway. With mirrored networking (Windows 11) 127.0.0.1 reaches them, so that's tried first.
func localTarget(port int) string {
	if !isWSL() || canConnect("127.0.0.1", port) {
		return "127.0.0.1"
	}
	gw := defaultGateway()
	if gw == nil {
		return "127.0.0.1"
	}
	// Not listening yet: still pick the Windows host when WSL is on its own NAT network (172.16.0.0/12).
	if canConnect(gw.String(), port) || (gw[0] == 172 && gw[1]&0xf0 == 16) {
		return gw.String()
	}
	return "127.0.0.1"
}

func canConnect(host string, port int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), 500*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// defaultGateway reads the IPv4 default route from /proc/net/route (hex, little-endian).
func defaultGateway() net.IP {
	b, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return nil
	}
	lines := strings.Split(string(b), "\n")
	for _, line := range lines[1:] {
		f := strings.Fields(line)
		if len(f) < 3 || f[1] != "00000000" {
			continue
		}
		v, err := strconv.ParseUint(f[2], 16, 32)
		if err != nil || v == 0 {
			continue
		}
		return net.IPv4(byte(v), byte(v>>8), byte(v>>16), byte(v>>24)).To4()
	}
	return nil
}

// refreshWSLTargets keeps deployer-tunnel pointed at the right address inside WSL. With WSL's default (NAT) networking the
// Windows host's address changes on every Windows restart, so a proxy written with the old one stops working. When a
// proxy's address no longer answers and another one does, the config is rewritten and frpc restarted. Never while the
// app itself is down (nothing answers), so a stopped app doesn't cause restarts.
func refreshWSLTargets(ctx context.Context) {
	if !isWSL() {
		return
	}
	b, err := os.ReadFile(frpcConf)
	if err != nil {
		return
	}
	lines := strings.Split(string(b), "\n")
	changed := false
	ipLine := -1
	for i, line := range lines {
		t := strings.TrimSpace(line)
		switch {
		case t == "[[proxies]]":
			ipLine = -1
		case strings.HasPrefix(t, "localIP = "):
			ipLine = i
		case strings.HasPrefix(t, "localPort = ") && ipLine >= 0:
			port, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(t, "localPort = ")))
			cur := strings.Trim(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(lines[ipLine]), "localIP = ")), `"`)
			if err == nil && !canConnect(cur, port) {
				if next := localTarget(port); next != cur && canConnect(next, port) {
					lines[ipLine] = fmt.Sprintf("localIP = %q", next)
					changed = true
				}
			}
			ipLine = -1
		}
	}
	if !changed {
		return
	}
	if err := writeFileAtomic(frpcConf, []byte(strings.Join(lines, "\n")), 0o600); err != nil {
		return
	}
	_, _ = run(ctx, 60*time.Second, "systemctl", "restart", tunnelUnit)
}

// legacyExtraProxies lists what a hand-installed tunnel publishes besides <name>-web and <name>-api (for example SSH
// or remote desktop added by hand). Taking over would drop those, which could cut off remote access, so it's refused.
func legacyExtraProxies(unit string) ([]string, error) {
	conf, err := legacyUnitConfig(unit)
	if err != nil {
		return nil, err
	}
	return configExtraProxies(conf, strings.TrimPrefix(unit, "varion-tunnel-"))
}

// legacyUnitConfig is the frpc config a varion-tunnel-<name> unit runs (its ExecStart's -c).
func legacyUnitConfig(unit string) (string, error) {
	b, err := os.ReadFile("/etc/systemd/system/" + unit + ".service")
	if err != nil {
		return "", err
	}
	var conf string
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "ExecStart=") {
			if m := reExecConfig.FindStringSubmatch(line); m != nil {
				conf = m[1]
			}
		}
	}
	if conf == "" {
		return "", fmt.Errorf("couldn't find the config %s runs", unit)
	}
	return conf, nil
}

// configExtraProxies lists what an frpc config publishes besides <name>-web and <name>-api.
func configExtraProxies(conf, name string) ([]string, error) {
	c, err := os.ReadFile(conf)
	if err != nil {
		return nil, err
	}
	var extra []string
	for _, line := range strings.Split(string(c), "\n") {
		t := strings.TrimSpace(line)
		// Old INI-style configs ([section] per proxy) aren't what the installer writes: treat any section as unknown.
		if strings.HasPrefix(t, "[") && t != "[[proxies]]" && !strings.HasPrefix(t, "[[") {
			extra = append(extra, t)
			continue
		}
		if m := reTomlKV.FindStringSubmatch(line); m != nil && m[1] == "name" {
			if n := strings.TrimSpace(m[2]); n != name+"-web" && n != name+"-api" {
				extra = append(extra, n)
			}
		}
	}
	return extra, nil
}

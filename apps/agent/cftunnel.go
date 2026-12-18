//go:build linux

package main

// Cloudflare Tunnel for local servers (machines behind a router). cloudflared, run by systemd as
// deployer-cloudflared, keeps an outbound connection to Cloudflare; the tunnel's ingress rules (which hostname goes to
// which local address) are set at Cloudflare by the dashboard, so the agent only needs the tunnel's token. Nothing is
// opened on the router and the home IP isn't published.
//
// cloudflared comes from Cloudflare's GitHub release, at the version the dashboard picks, and the downloaded binary
// must match the sha256 GitHub lists for it (the dashboard passes it along).

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	cloudflaredPath     = "/usr/local/lib/deployer-agent/cloudflared"
	cloudflaredEnv      = "/etc/deployer-agent/cloudflared.env" // TUNNEL_TOKEN=…, 0600
	cloudflaredMetrics  = "127.0.0.1:7401"                      // cloudflared's metrics and /ready, local only
	cloudflaredUnit     = "deployer-cloudflared"
	cloudflaredUnitFile = "/etc/systemd/system/deployer-cloudflared.service"
)

type applyCloudflaredSpec struct {
	Version string  `json:"version"`
	URL     string  `json:"url"`
	Sha256  string  `json:"sha256"`
	Token   *string `json:"token"`
}

type CloudflaredStatus struct {
	Version     *string `json:"version"`
	Active      bool    `json:"active"`
	Connections int     `json:"connections"`
	Error       *string `json:"error"`
}

var (
	reCfVersion = regexp.MustCompile(`^\d{4}\.\d{1,2}\.\d{1,3}$`)
	reCfURL     = regexp.MustCompile(`^https://github\.com/cloudflare/cloudflared/releases/download/[0-9.]+/cloudflared-linux-(amd64|arm64)$`)
	reCfToken   = regexp.MustCompile(`^[A-Za-z0-9+/=_-]{20,4000}$`)
	reCfVerOut  = regexp.MustCompile(`version (\d{4}\.\d{1,2}\.\d{1,3})`)
)

func applyCloudflared(ctx context.Context, s applyCloudflaredSpec, out io.Writer) error {
	if s.Token == nil {
		fmt.Fprintln(out, "No hostnames left for this server: stopping and removing deployer-cloudflared.")
		_, _ = run(ctx, 30*time.Second, "systemctl", "disable", "--now", cloudflaredUnit)
		_ = os.Remove(cloudflaredUnitFile)
		_ = os.Remove(cloudflaredEnv)
		_, _ = run(ctx, 30*time.Second, "systemctl", "daemon-reload")
		return nil
	}
	if !reCfToken.MatchString(*s.Token) {
		return errors.New("the tunnel token is empty or has unexpected characters")
	}
	if err := ensureCloudflared(ctx, s, out); err != nil {
		return err
	}
	if err := writeFileAtomic(cloudflaredEnv, []byte("TUNNEL_TOKEN="+*s.Token+"\n"), 0o600); err != nil {
		return err
	}
	unit := `[Unit]
Description=Deployer Cloudflare Tunnel (cloudflared, managed by deployer-agent)
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=` + cloudflaredEnv + `
ExecStart=` + cloudflaredPath + ` tunnel --no-autoupdate --metrics ` + cloudflaredMetrics + ` run
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`
	if err := writeFileAtomic(cloudflaredUnitFile, []byte(unit), 0o644); err != nil {
		return err
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", cloudflaredUnit}, {"restart", cloudflaredUnit}} {
		if _, err := run(ctx, 60*time.Second, "systemctl", args...); err != nil {
			return fmt.Errorf("systemctl %s: %w", strings.Join(args, " "), err)
		}
	}
	fmt.Fprintln(out, "deployer-cloudflared started. Waiting for it to connect to Cloudflare…")

	deadline := time.Now().Add(45 * time.Second)
	for {
		if n, err := cloudflaredReady(ctx); err == nil && n > 0 {
			fmt.Fprintf(out, "Connected to Cloudflare (%d connection(s)).\n", n)
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("cloudflared didn't connect to Cloudflare within 45 s (journalctl -u deployer-cloudflared shows why)")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// ensureCloudflared installs the asked-for cloudflared version unless it's already there.
func ensureCloudflared(ctx context.Context, s applyCloudflaredSpec, out io.Writer) error {
	if !reCfVersion.MatchString(s.Version) || !reCfURL.MatchString(s.URL) || len(s.Sha256) != 64 {
		return errors.New("cloudflared needs a version, a GitHub release URL and a sha256")
	}
	if cloudflaredVersion(ctx) == s.Version {
		return nil
	}
	fmt.Fprintf(out, "Installing cloudflared %s from %s\n", s.Version, s.URL)
	var buf bytes.Buffer
	if _, err := download(ctx, s.URL, &buf, 256<<20, out); err != nil {
		return fmt.Errorf("couldn't download cloudflared (does this machine reach github.com?): %w", err)
	}
	sum := sha256.Sum256(buf.Bytes())
	if got := hex.EncodeToString(sum[:]); !strings.EqualFold(got, s.Sha256) {
		return fmt.Errorf("downloaded cloudflared doesn't match: sha256 %s, expected %s", got, s.Sha256)
	}
	if err := writeFileAtomic(cloudflaredPath, buf.Bytes(), 0o755); err != nil {
		return err
	}
	if v := cloudflaredVersion(ctx); v != s.Version {
		return fmt.Errorf("installed cloudflared reports version %q, expected %q", v, s.Version)
	}
	fmt.Fprintf(out, "cloudflared %s installed\n", s.Version)
	return nil
}

func cloudflaredVersion(ctx context.Context) string {
	if _, err := os.Stat(cloudflaredPath); err != nil {
		return ""
	}
	b, err := run(ctx, 10*time.Second, cloudflaredPath, "--version")
	if err != nil {
		return ""
	}
	if m := reCfVerOut.FindSubmatch(b); m != nil {
		return string(m[1])
	}
	return ""
}

// cloudflaredReady asks cloudflared's /ready how many edge connections it has.
func cloudflaredReady(ctx context.Context) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+cloudflaredMetrics+"/ready", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	var body struct {
		ReadyConnections int `json:"readyConnections"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&body); err != nil {
		return 0, err
	}
	return body.ReadyConnections, nil
}

// collectCloudflared reports deployer-cloudflared. Nil on a server without it.
func collectCloudflared(ctx context.Context) *CloudflaredStatus {
	if _, err := os.Stat(cloudflaredUnitFile); err != nil {
		return nil
	}
	st := &CloudflaredStatus{}
	if v := cloudflaredVersion(ctx); v != "" {
		st.Version = &v
	}
	st.Active = unitActive(ctx, cloudflaredUnit)
	if !st.Active {
		st.Error = strPtr("deployer-cloudflared isn't running (journalctl -u deployer-cloudflared shows why)")
		return st
	}
	n, err := cloudflaredReady(ctx)
	st.Connections = n
	if err != nil {
		st.Error = strPtr("cloudflared's status didn't answer: " + err.Error())
	} else if n == 0 {
		st.Error = strPtr("cloudflared has no connection to Cloudflare (journalctl -u deployer-cloudflared shows why)")
	}
	return st
}

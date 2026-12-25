//go:build linux

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Uploaded sites (agents from 0.43.0): a zip of a static site, uploaded to the dashboard, served by Caddy straight
// from disk under its own hostname. deploySite downloads the zip from the control plane (only from there), unpacks
// one folder of it into a new release and points the site's route at it; with no URL it points the route at a release
// already on the machine (going back). The last two releases are kept. removeSite takes the route and the files away.
// Built single-page apps (a Vite or React dist folder) are served too: with `spa` every path that isn't a file gets
// the start file, so the app's own routes work when opened or reloaded.

const sitesDir = frontendsDir + "/_sites" // seen by Caddy as /srv/frontends/_sites

var (
	reRelease  = regexp.MustCompile(`^r[0-9]{1,6}$`)
	reSitePath = regexp.MustCompile(`^[A-Za-z0-9._ ()@+-]+(/[A-Za-z0-9._ ()@+-]+)*$`)
)

type deploySiteSpec struct {
	Code    string `json:"code"`
	Release string `json:"release"`
	// The zip's path on the control plane (/agent/site-zip/...). Empty: the release is already on the machine.
	URL    string `json:"url"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
	// The folder inside the zip that is the site ("" for the zip's top level).
	Root string `json:"root"`
	// The file "/" serves, at the top of Root (index.html, or home.html and the like).
	Entry     string   `json:"entry"`
	SPA       bool     `json:"spa"`
	Hostnames []string `json:"hostnames"`
}

type removeSiteSpec struct {
	Code string `json:"code"`
}

const siteMaxZip = 2 << 30

func siteRouteID(code string) string { return "deployersite-" + code }

func (s deploySiteSpec) validate(controlURL string) error {
	if !reCode.MatchString(s.Code) {
		return errors.New("bad site code")
	}
	if !reRelease.MatchString(s.Release) {
		return errors.New("bad release")
	}
	if s.Root != "" && !reSitePath.MatchString(s.Root) {
		return errors.New("bad folder")
	}
	// The start file sits at the top of the site's folder, so the paths in it work from "/".
	if !reSitePath.MatchString(s.Entry) || strings.Contains(s.Entry, "/") || s.Entry == "." || s.Entry == ".." {
		return errors.New("bad start file")
	}
	if len(s.Hostnames) == 0 {
		return errors.New("a site needs a hostname")
	}
	for _, h := range s.Hostnames {
		if !reHostname.MatchString(h) {
			return fmt.Errorf("bad hostname %q", h)
		}
	}
	if s.URL != "" {
		// Only a path on the control plane: it's fetched from the address this agent is connected through (from
		// 0.43.1; 0.43.0 wanted a whole URL, which failed when the agent reaches the dashboard another way).
		if !strings.HasPrefix(s.URL, "/agent/site-zip/") || strings.ContainsAny(s.URL, "?#\\") || strings.Contains(s.URL, "..") {
			return errors.New("a site's zip only comes from this agent's own control plane")
		}
		if len(s.Sha256) != 64 || s.Size <= 0 || s.Size > siteMaxZip {
			return errors.New("bad zip size or checksum")
		}
	}
	for _, p := range strings.Split(s.Root+"/"+s.Entry, "/") {
		if p == ".." {
			return errors.New("bad path")
		}
	}
	return nil
}

func deploySite(ctx context.Context, controlURL string, s deploySiteSpec, out io.Writer) error {
	if err := s.validate(controlURL); err != nil {
		return err
	}
	base := filepath.Join(sitesDir, s.Code)
	dir := filepath.Join(base, s.Release)
	if err := os.MkdirAll(base, 0o755); err != nil {
		return err
	}
	if s.URL != "" {
		s.URL = "http" + strings.TrimPrefix(strings.TrimSuffix(controlURL, "/agent/ws"), "ws") + s.URL
		if err := fetchSite(ctx, s, base, dir, out); err != nil {
			return err
		}
	} else if _, err := os.Stat(dir); err != nil {
		return fmt.Errorf("release %s isn't on this machine any more; upload the site again", s.Release)
	} else {
		fmt.Fprintf(out, "Going back to release %s, still on the machine\n", s.Release)
	}
	if fi, err := os.Stat(filepath.Join(dir, filepath.FromSlash(s.Entry))); err != nil || fi.IsDir() {
		return fmt.Errorf("the start file %s isn't in release %s", s.Entry, s.Release)
	}
	root := caddyFrontendsDir + "/_sites/" + s.Code + "/" + s.Release
	fmt.Fprintf(out, "\n==> Serving %s from %s\n", strings.Join(s.Hostnames, ", "), s.Release)
	if err := putRoute(ctx, siteRoute(siteRouteID(s.Code), s.Hostnames, root, s.Entry, s.SPA)); err != nil {
		return err
	}
	// Folders are named in the order they were made; the release served now counts as the newest.
	now := time.Now()
	_ = os.Chtimes(dir, now, now)
	pruneReleases(base, s.Release, out)
	fmt.Fprintf(out, "\nDone: %s is live.\n", s.Release)
	return nil
}

// fetchSite downloads the zip, checks it, and unpacks its site folder into dir.
func fetchSite(ctx context.Context, s deploySiteSpec, base, dir string, out io.Writer) error {
	zipPath := filepath.Join(base, s.Release+".zip")
	partial := dir + ".partial"
	defer os.Remove(zipPath)
	_ = os.RemoveAll(partial)
	fmt.Fprintf(out, "==> Downloading the site (%d MB)\n", (s.Size+(1<<20)-1)>>20)
	f, err := os.OpenFile(zipPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := download(ctx, s.URL, io.MultiWriter(f, h), siteMaxZip, out)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("downloading the zip: %w", err)
	}
	if n != s.Size || hex.EncodeToString(h.Sum(nil)) != s.Sha256 {
		return errors.New("the zip that arrived isn't the one uploaded (size or checksum differs)")
	}
	fmt.Fprintln(out, "==> Unpacking")
	files, size, err := unzipSite(zipPath, s.Root, partial)
	if err != nil {
		_ = os.RemoveAll(partial)
		return err
	}
	fmt.Fprintf(out, "%d files, %d MB\n", files, (size+(1<<20)-1)>>20)
	info, _ := json.Marshal(releaseInfo{Version: s.Release, Deployed: time.Now().UTC().Format(time.RFC3339)})
	_ = os.WriteFile(filepath.Join(partial, releaseInfoFile), info, 0o644)
	_ = os.RemoveAll(dir)
	return os.Rename(partial, dir)
}

// siteRoute serves a static site. "/" gets the start file. Paths that aren't files try a folder's index and then
// <path>.html (so /about finds about.html); for a single-page app, everything else gets the start file instead. HTML
// is never cached, so a new upload shows at once.
func siteRoute(id string, hostnames []string, root, entry string, spa bool) caddyRoute {
	entry = "/" + entry
	try := []string{"{http.request.uri.path}", "{http.request.uri.path}/", "{http.request.uri.path}.html"}
	if spa {
		try = []string{"{http.request.uri.path}", "{http.request.uri.path}/", entry}
	}
	noCache := map[string]any{"handler": "headers", "response": map[string]any{"set": map[string][]string{"Cache-Control": {"no-cache"}}}}
	return caddyRoute{
		ID:    id,
		Match: []map[string]any{{"host": hostnames}},
		Handle: []map[string]any{{
			"handler": "subroute",
			"routes": []map[string]any{
				{"handle": []map[string]any{{"handler": "vars", "root": root}}},
				{
					"match":  []map[string]any{{"path": []string{"/"}}},
					"handle": []map[string]any{{"handler": "rewrite", "uri": entry}},
				},
				{
					"match":  []map[string]any{{"file": map[string]any{"try_files": try}}},
					"handle": []map[string]any{{"handler": "rewrite", "uri": "{http.matchers.file.relative}"}},
				},
				{"match": []map[string]any{{"path": []string{"*.html", "*.htm"}}}, "handle": []map[string]any{noCache}},
				{"handle": []map[string]any{
					{"handler": "encode", "encodings": map[string]any{"gzip": map[string]any{}, "zstd": map[string]any{}}},
					{"handler": "file_server", "hide": []string{releaseInfoFile}},
				}},
			},
		}},
		Terminal: true,
	}
}

func removeSite(ctx context.Context, s removeSiteSpec, out io.Writer) error {
	if !reCode.MatchString(s.Code) {
		return errors.New("bad site code")
	}
	_, status, err := caddy(ctx, http.MethodDelete, "/id/"+siteRouteID(s.Code), nil)
	if err != nil {
		return err
	}
	if status == http.StatusOK {
		fmt.Fprintln(out, "Removed its route")
	}
	if err := os.RemoveAll(filepath.Join(sitesDir, s.Code)); err != nil {
		return err
	}
	fmt.Fprintln(out, "Removed its files")
	return nil
}

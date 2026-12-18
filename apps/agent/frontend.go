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
	"sort"
	"strings"
	"time"
)

// Static frontends (admin, and later the other SPAs). A release is a folder of built files; Caddy serves the live
// one straight from disk, so there's no container to run. The deployer-caddy container sees /opt/deployer/frontends as
// /srv/frontends (read-only).

const (
	frontendsDir      = "/opt/deployer/frontends"
	caddyFrontendsDir = "/srv/frontends"
	releaseInfoFile   = ".deployer-release.json"
	keepReleases      = 2 // the live one and one to roll back to
)

type releaseInfo struct {
	Version  string `json:"version"`
	Image    string `json:"image"`
	Deployed string `json:"deployed"`
}

func frontendDir(code, component string) string { return filepath.Join(frontendsDir, code, component) }

func deploySPA(ctx context.Context, s deploySpec, out io.Writer) error {
	ref := s.Image + ":" + s.Version
	fmt.Fprintf(out, "Deploying %s %s for %s (static files)\n", s.Component, s.Version, s.Code)

	fmt.Fprintf(out, "\n==> Pulling %s\n", ref)
	if err := pull(ctx, ref, s.Registry, out); err != nil {
		return fmt.Errorf("pull failed: %w", err)
	}

	base := frontendDir(s.Code, s.Component)
	if err := os.MkdirAll(base, 0o755); err != nil {
		return err
	}
	release := fmt.Sprintf("%s-%d", s.Version, time.Now().Unix())
	dir := filepath.Join(base, release)
	tmp := dir + ".partial"
	_ = os.RemoveAll(tmp)

	// Copy /site out of the image without running it.
	holder := fmt.Sprintf("deployer-%s-%s-extract", s.Code, s.Component)
	_ = docker(ctx, io.Discard, "rm", "-f", holder)
	if err := docker(ctx, out, "create", "--name", holder, ref, "noop"); err != nil {
		return fmt.Errorf("reading the image: %w", err)
	}
	err := docker(ctx, out, "cp", holder+":/site", tmp)
	_ = docker(context.Background(), io.Discard, "rm", "-f", holder)
	if err != nil {
		_ = os.RemoveAll(tmp)
		return fmt.Errorf("copying the files out of the image: %w", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "index.html")); err != nil {
		_ = os.RemoveAll(tmp)
		return errors.New("the image has no /site/index.html")
	}

	if s.SiteConfig != nil {
		b, _ := json.MarshalIndent(s.SiteConfig, "", "  ")
		if err := os.WriteFile(filepath.Join(tmp, "config.json"), append(b, '\n'), 0o644); err != nil {
			_ = os.RemoveAll(tmp)
			return err
		}
		fmt.Fprintf(out, "Wrote config.json (%s)\n", strings.Join(sortedKeys(s.SiteConfig), ", "))
	}
	info, _ := json.Marshal(releaseInfo{Version: s.Version, Image: ref, Deployed: time.Now().UTC().Format(time.RFC3339)})
	_ = os.WriteFile(filepath.Join(tmp, releaseInfoFile), info, 0o644)
	// docker cp keeps the image's owners and modes; make sure Caddy (any user) can read everything.
	_ = filepath.Walk(tmp, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if fi.IsDir() {
			return os.Chmod(p, 0o755)
		}
		return os.Chmod(p, 0o644)
	})
	if err := os.Rename(tmp, dir); err != nil {
		return err
	}
	n, size := countFiles(dir)
	fmt.Fprintf(out, "Unpacked %d files (%.1f MB) into %s\n", n, float64(size)/1e6, dir)

	fmt.Fprintf(out, "\n==> Routing %s to %s\n", strings.Join(s.Hostnames, ", "), release)
	root := filepath.ToSlash(filepath.Join(caddyFrontendsDir, s.Code, s.Component, release))
	if err := putRoute(ctx, spaRoute(routeID(s.Code, s.Component), s.Hostnames, root)); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	if err := lanSync(ctx, s.Code, s.Component, out); err != nil {
		return err
	}

	pruneReleases(base, release, out)
	fmt.Fprintf(out, "\nDone: %s %s is live.\n", s.Component, s.Version)
	return nil
}

// spaRoute serves a single-page app: files that exist are served as they are, every other path gets index.html.
// index.html and config.json are never cached; the hashed js/css bundles are cached for a year.
func spaRoute(id string, hostnames []string, root string) caddyRoute {
	return caddyRoute{
		ID:    id,
		Match: []map[string]any{{"host": hostnames}},
		Handle: []map[string]any{{
			"handler": "subroute",
			"routes": []map[string]any{
				{"handle": []map[string]any{{"handler": "vars", "root": root}}},
				{
					"match":  []map[string]any{{"file": map[string]any{"try_files": []string{"{http.request.uri.path}", "/index.html"}}}},
					"handle": []map[string]any{{"handler": "rewrite", "uri": "{http.matchers.file.relative}"}},
				},
				{
					"match":  []map[string]any{{"path": []string{"/js/*", "/css/*", "/fonts/*", "/img/*"}}},
					"handle": []map[string]any{{"handler": "headers", "response": map[string]any{"set": map[string][]string{"Cache-Control": {"public, max-age=31536000, immutable"}}}}},
				},
				{
					"match":  []map[string]any{{"path": []string{"/index.html", "/config.json", "/version.json"}}},
					"handle": []map[string]any{{"handler": "headers", "response": map[string]any{"set": map[string][]string{"Cache-Control": {"no-cache"}}}}},
				},
				{"handle": []map[string]any{
					{"handler": "encode", "encodings": map[string]any{"gzip": map[string]any{}, "zstd": map[string]any{}}},
					{"handler": "file_server"},
				}},
			},
		}},
		Terminal: true,
	}
}

// putRoute replaces the route with the same @id, or appends it.
func putRoute(ctx context.Context, route caddyRoute) error {
	_, status, err := caddy(ctx, http.MethodGet, "/id/"+route.ID, nil)
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	var b []byte
	if status == http.StatusOK {
		b, status, err = caddy(ctx, http.MethodPatch, "/id/"+route.ID, route)
	} else {
		b, status, err = caddy(ctx, http.MethodPost, "/config/apps/http/servers/deployer/routes", route)
	}
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	if status >= 300 {
		return fmt.Errorf("caddy refused the route (%d): %s", status, strings.TrimSpace(string(b)))
	}
	return nil
}

// liveRoots maps route id -> the release folder name its static files come from.
func liveRoots(ctx context.Context) map[string]string {
	b, status, err := caddy(ctx, http.MethodGet, "/config/apps/http/servers/deployer/routes", nil)
	out := map[string]string{}
	if err != nil || status != http.StatusOK {
		return out
	}
	var routes []struct {
		ID     string `json:"@id"`
		Handle []struct {
			Routes []struct {
				Handle []struct {
					Handler string `json:"handler"`
					Root    string `json:"root"`
				} `json:"handle"`
			} `json:"routes"`
		} `json:"handle"`
	}
	if json.Unmarshal(b, &routes) != nil {
		return out
	}
	for _, r := range routes {
		for _, h := range r.Handle {
			for _, sr := range h.Routes {
				for _, hh := range sr.Handle {
					if hh.Handler == "vars" && hh.Root != "" {
						out[r.ID] = filepath.Base(hh.Root)
					}
				}
			}
		}
	}
	return out
}

// pruneReleases keeps the live release and the newest other one, and deletes the rest.
func pruneReleases(base, live string, out io.Writer) {
	rels := listReleases(base)
	kept := 0
	for _, r := range rels {
		if r.name == live {
			continue
		}
		kept++
		if kept < keepReleases {
			fmt.Fprintf(out, "Keeping %s for a rollback\n", r.name)
			continue
		}
		if err := os.RemoveAll(filepath.Join(base, r.name)); err == nil {
			fmt.Fprintf(out, "Removed old release %s\n", r.name)
		}
	}
}

type release struct {
	name string
	info releaseInfo
	mod  time.Time
}

// listReleases returns a component's release folders, newest first.
func listReleases(base string) []release {
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	var rels []release
	for _, e := range entries {
		if !e.IsDir() || strings.HasSuffix(e.Name(), ".partial") {
			continue
		}
		r := release{name: e.Name()}
		if b, err := os.ReadFile(filepath.Join(base, e.Name(), releaseInfoFile)); err == nil {
			_ = json.Unmarshal(b, &r.info)
		}
		if fi, err := e.Info(); err == nil {
			r.mod = fi.ModTime()
		}
		rels = append(rels, r)
	}
	sort.Slice(rels, func(i, j int) bool { return rels[i].mod.After(rels[j].mod) })
	return rels
}

// collectFrontends reports each frontend release folder like a container, so the dashboard shows them together.
func collectFrontends(ctx context.Context) []DeployedContainer {
	codes, err := os.ReadDir(frontendsDir)
	if err != nil {
		return nil
	}
	live := liveRoots(ctx)
	var out []DeployedContainer
	for _, c := range codes {
		if !c.IsDir() || !reCode.MatchString(c.Name()) {
			continue
		}
		comps, _ := os.ReadDir(filepath.Join(frontendsDir, c.Name()))
		for _, comp := range comps {
			if !comp.IsDir() {
				continue
			}
			for _, r := range listReleases(filepath.Join(frontendsDir, c.Name(), comp.Name())) {
				out = append(out, DeployedContainer{
					Code:      c.Name(),
					Component: comp.Name(),
					Container: r.name,
					Image:     r.info.Image,
					Version:   r.info.Version,
					State:     "files",
					StartedAt: strPtr(r.info.Deployed),
					Live:      live[routeID(c.Name(), comp.Name())] == r.name,
				})
			}
		}
	}
	return out
}

func countFiles(dir string) (n int, size int64) {
	_ = filepath.Walk(dir, func(_ string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() {
			n++
			size += fi.Size()
		}
		return nil
	})
	return
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

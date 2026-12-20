//go:build linux

package main

// Virtual directories on the server's Caddy (see virtualdirs_check.go). Each component's directories are one route,
// deployerdirs-<code>-<component>, kept ahead of the app's own route: it matches the app's hostnames and the
// directories' paths, and serves those from the folders; every other path goes on to the app. Changing them changes
// only this route: the app and its container are left alone.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func dirsRouteID(code, component string) string { return "deployerdirs-" + code + "-" + component }

// caddyHostMounts lists the server folder roots deployer-caddy can read (as /host/<root>).
func caddyHostMounts(ctx context.Context) map[string]bool {
	out, err := run(ctx, 10*time.Second, "docker", "inspect", "-f", "{{range .Mounts}}{{.Destination}} {{end}}", "deployer-caddy")
	seen := map[string]bool{}
	if err != nil {
		return seen
	}
	for _, d := range strings.Fields(string(out)) {
		if strings.HasPrefix(d, hostRoot+"/") {
			seen[strings.TrimPrefix(d, hostRoot)+"/"] = true
		}
	}
	return seen
}

// rootOf is the server folder root a folder is under (/srv/, /var/www/…).
func rootOf(p string) string {
	for _, r := range serverFolderRoots {
		if strings.HasPrefix(p+"/", r) {
			return r
		}
	}
	return ""
}

func applyVirtualDirs(ctx context.Context, s applyVirtualDirsSpec, out io.Writer) error {
	if err := s.check(); err != nil {
		return err
	}
	id := dirsRouteID(s.Code, s.Component)
	_, status, err := caddy(ctx, http.MethodGet, "/id/"+id, nil)
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	exists := status == http.StatusOK
	if len(s.Dirs) == 0 {
		if exists {
			if _, st, err := caddy(ctx, http.MethodDelete, "/id/"+id, nil); err != nil || st >= 300 {
				return fmt.Errorf("removing Caddy route %s failed (%d): %v", id, st, err)
			}
			fmt.Fprintf(out, "Removed the virtual directories of %s\n", s.Component)
		} else {
			fmt.Fprintln(out, "No virtual directories.")
		}
		return nil
	}

	// Each folder as it is on the server: a folder, under a root once symlinks are followed.
	reals := make([]string, len(s.Dirs))
	need := map[string]bool{}
	for i, d := range s.Dirs {
		real, err := filepath.EvalSymlinks(d.Folder)
		if err != nil {
			return fmt.Errorf("%s: %w", d.Folder, err)
		}
		st, err := os.Stat(real)
		if err != nil {
			return fmt.Errorf("%s: %w", d.Folder, err)
		}
		if !st.IsDir() {
			return fmt.Errorf("%s isn't a folder", d.Folder)
		}
		if !underRoot(real + "/") {
			return fmt.Errorf("%s leads to %s, which isn't under %s", d.Folder, real, strings.Join(serverFolderRoots, ", "))
		}
		reals[i] = real
		need[rootOf(real)] = true
	}

	// Caddy reads the folders through read-only mounts of the roots. A Caddy set up before those existed is started
	// again, once, by its setup step (which keeps its routes).
	mounted := caddyHostMounts(ctx)
	for r := range need {
		if mounted[r] {
			continue
		}
		step := "caddy"
		if hostNet() {
			step = "caddy-local"
		}
		fmt.Fprintf(out, "Caddy can't read %s yet: starting it again with the server folders mounted read-only (its sites are back within seconds)\n", r)
		if err := runSetup(ctx, []string{step}, out); err != nil {
			return err
		}
		mounted = caddyHostMounts(ctx)
		if !mounted[r] {
			return fmt.Errorf("Caddy still can't read %s", r)
		}
		break
	}
	for r := range need {
		if !mounted[r] {
			return fmt.Errorf("Caddy can't read %s", r)
		}
	}

	var paths []string
	var routes []map[string]any
	for i, d := range s.Dirs {
		paths = append(paths, d.Path, d.Path+"/*")
		fs := map[string]any{"handler": "file_server", "root": hostRoot + reals[i], "hide": []string{".*"}}
		if d.Listing {
			// Caddy reads the template from its run folder, mounted at /run/caddy in its container.
			name := browseTemplateName(d.Path)
			if err := os.WriteFile(filepath.Join(caddyRunDir, name), []byte(browseTemplate(d.Path)), 0o644); err != nil {
				return fmt.Errorf("writing the file list template: %w", err)
			}
			fs["browse"] = map[string]any{"template_file": "/run/caddy/" + name}
		}
		routes = append(routes,
			map[string]any{
				"match":  []map[string]any{{"path": []string{d.Path}}},
				"handle": []map[string]any{{"handler": "static_response", "status_code": 308, "headers": map[string][]string{"Location": {d.Path + "/"}}}},
			},
			map[string]any{
				"match":  []map[string]any{{"path": []string{d.Path + "/*"}}},
				"handle": []map[string]any{{"handler": "rewrite", "strip_path_prefix": d.Path}, fs},
			},
		)
		listing := "no listing"
		if d.Listing {
			listing = "with a file list"
		}
		fmt.Fprintf(out, "%s → %s (read-only, %s)\n", d.Path, d.Folder, listing)
	}
	route := caddyRoute{
		ID:       id,
		Match:    []map[string]any{{"host": s.Hostnames, "path": paths}},
		Handle:   []map[string]any{{"handler": "subroute", "routes": routes}},
		Terminal: true,
	}
	var b []byte
	if exists {
		b, status, err = caddy(ctx, http.MethodPatch, "/id/"+id, route)
	} else {
		// Inserted first, so it comes before the app's own route for the same hostnames.
		b, status, err = caddy(ctx, http.MethodPut, "/config/apps/http/servers/deployer/routes/0", route)
	}
	if err != nil {
		return fmt.Errorf("caddy admin API: %w", err)
	}
	if status >= 300 {
		return fmt.Errorf("caddy refused the virtual directories (%d): %s", status, strings.TrimSpace(string(b)))
	}
	fmt.Fprintf(out, "Serving %d virtual director%s on %s\n", len(s.Dirs), map[bool]string{true: "y", false: "ies"}[len(s.Dirs) == 1], strings.Join(s.Hostnames, ", "))
	return nil
}

// removeDirsRoutes takes off the virtual directory routes of a deployment (component "" : all its components).
func removeDirsRoutes(ctx context.Context, code, component string, out io.Writer) error {
	b, status, err := caddy(ctx, http.MethodGet, "/config/apps/http/servers/deployer/routes", nil)
	if err != nil || status != http.StatusOK {
		return nil
	}
	var routes []struct {
		ID string `json:"@id"`
	}
	if json.Unmarshal(b, &routes) != nil {
		return nil
	}
	for _, r := range routes {
		match := r.ID == dirsRouteID(code, component) || (component == "" && strings.HasPrefix(r.ID, dirsRouteID(code, "")))
		if !match {
			continue
		}
		if _, st, err := caddy(ctx, http.MethodDelete, "/id/"+r.ID, nil); err != nil || st >= 300 {
			return fmt.Errorf("removing Caddy route %s failed (%d): %v", r.ID, st, err)
		}
		fmt.Fprintf(out, "Removed Caddy route %s\n", r.ID)
	}
	return nil
}

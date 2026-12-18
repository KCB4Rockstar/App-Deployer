package main

// Server folders: folders already on the server (shared files, say) that an app's container reads. Each is mounted
// read-only, and only from the roots below, so a deploy can never hand a container the agent's token, /etc or a home
// folder. The check is here (not in the linux-only service.go) so it's tested on every platform.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type serverFolder struct {
	Host string `json:"host"` // on the server: /srv/fileSharing/scripts
	Path string `json:"path"` // in the container: /srv/files/scripts
}

// serverFolderRoots are where a server folder may be. Paths are compared after cleaning and, on the server, after
// following symlinks.
var serverFolderRoots = []string{"/srv/", "/var/www/", "/mnt/", "/media/"}

var reFolderPath = regexp.MustCompile(`^/[A-Za-z0-9._/ -]{1,200}$`)

// underRoot says whether a cleaned absolute path is inside one of the roots (not a root itself).
func underRoot(p string) bool {
	for _, r := range serverFolderRoots {
		if strings.HasPrefix(p, r) && len(p) > len(r) {
			return true
		}
	}
	return false
}

// checkServerFolders checks a deploy's server folders as written (no file system access).
func checkServerFolders(folders []serverFolder, volumes []string) error {
	if len(folders) > 10 {
		return errors.New("too many server folders")
	}
	seen := map[string]bool{}
	for _, f := range folders {
		for _, p := range []string{f.Host, f.Path} {
			if !reFolderPath.MatchString(p) || strings.Contains(p, "..") || strings.Contains(p, "//") || strings.ContainsAny(p, ":,") {
				return fmt.Errorf("bad server folder path %q", p)
			}
		}
		if !underRoot(filepath.ToSlash(filepath.Clean(f.Host)) + "/") {
			return fmt.Errorf("server folder %s isn't under %s", f.Host, strings.Join(serverFolderRoots, ", "))
		}
		if f.Path == "/" || seen[f.Path] {
			return fmt.Errorf("server folder path %q in the container is used twice or is /", f.Path)
		}
		for _, v := range volumes {
			if v == f.Path {
				return fmt.Errorf("%s is both a server folder and one of the component's own folders", f.Path)
			}
		}
		seen[f.Path] = true
	}
	return nil
}

// resolveServerFolders checks each folder on the server itself: it exists, is a folder, and (symlinks followed) is
// still under a root. Returns the -v arguments, each read-only.
func resolveServerFolders(folders []serverFolder) ([]string, error) {
	var args []string
	for _, f := range folders {
		real, err := filepath.EvalSymlinks(f.Host)
		if err != nil {
			return nil, fmt.Errorf("server folder %s: %w", f.Host, err)
		}
		st, err := os.Stat(real)
		if err != nil {
			return nil, fmt.Errorf("server folder %s: %w", f.Host, err)
		}
		if !st.IsDir() {
			return nil, fmt.Errorf("server folder %s isn't a folder", f.Host)
		}
		if !underRoot(filepath.ToSlash(real) + "/") {
			return nil, fmt.Errorf("server folder %s leads to %s, which isn't under %s", f.Host, real, strings.Join(serverFolderRoots, ", "))
		}
		args = append(args, "-v", real+":"+f.Path+":ro")
	}
	return args, nil
}

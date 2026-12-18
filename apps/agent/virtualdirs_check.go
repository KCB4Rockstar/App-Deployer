package main

// Virtual directories: a URL path of an app's hostnames served straight from a folder on the server by the server's
// own Caddy (in front of the app), e.g. fellaguy.in/IW3-usermaps/ from /srv/fileSharing/IW3-usermaps. Folders come
// only from the server folder roots (serverfolders.go), and Caddy sees those read-only. The checks are here (not in
// the linux-only virtualdirs.go) so they're tested on every platform.

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

type virtualDir struct {
	Path    string `json:"path"`    // URL path: /IW3-usermaps
	Folder  string `json:"folder"`  // on the server: /srv/fileSharing/IW3-usermaps
	Listing bool   `json:"listing"` // show a file list for folders
}

type applyVirtualDirsSpec struct {
	Code      string       `json:"code"`
	Component string       `json:"component"`
	Hostnames []string     `json:"hostnames"`
	Dirs      []virtualDir `json:"dirs"`
}

var (
	reURLPath = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)
	// The same as deploy.go's reCode and reHostname, which only build on Linux.
	reVDName = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}$`)
	reVDHost = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
)

func checkVirtualDirs(dirs []virtualDir) error {
	if len(dirs) > 20 {
		return errors.New("too many virtual directories")
	}
	seen := map[string]bool{}
	for _, d := range dirs {
		if !reURLPath.MatchString(d.Path) || strings.Contains(d.Path, "..") || len(d.Path) > 200 {
			return fmt.Errorf("bad virtual directory path %q", d.Path)
		}
		low := strings.ToLower(d.Path)
		if seen[low] {
			return fmt.Errorf("virtual directory %s is listed twice", d.Path)
		}
		seen[low] = true
		if !reFolderPath.MatchString(d.Folder) || strings.Contains(d.Folder, "..") || strings.Contains(d.Folder, "//") || strings.ContainsAny(d.Folder, ":,") {
			return fmt.Errorf("bad folder %q", d.Folder)
		}
		if !underRoot(filepath.ToSlash(filepath.Clean(d.Folder)) + "/") {
			return fmt.Errorf("folder %s isn't under %s", d.Folder, strings.Join(serverFolderRoots, ", "))
		}
	}
	return nil
}

func (s applyVirtualDirsSpec) check() error {
	if !reVDName.MatchString(s.Code) || !reVDName.MatchString(s.Component) {
		return errors.New("bad code or component")
	}
	if len(s.Hostnames) == 0 && len(s.Dirs) > 0 {
		return errors.New("virtual directories need the app's hostnames")
	}
	for _, h := range s.Hostnames {
		if !reVDHost.MatchString(h) {
			return fmt.Errorf("bad hostname %q", h)
		}
	}
	return checkVirtualDirs(s.Dirs)
}

// hostRoot is where the server folder roots appear in the Caddy container (read-only): /srv/x -> /host/srv/x.
const hostRoot = "/host"

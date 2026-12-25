package main

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	siteMaxFiles = 200_000
	siteMaxBytes = 4 << 30 // unpacked
)

// skipInZip is what zip tools add that isn't part of a site.
func skipInZip(name string) bool {
	base := path.Base(name)
	return strings.HasPrefix(name, "__MACOSX/") || base == ".DS_Store" || base == "Thumbs.db" || base == "desktop.ini"
}

// unzipSite writes the files under root (all of them for "") into dest, with root's own name taken off. Only plain
// files and folders: links, absolute paths and ".." are refused, so nothing lands outside dest.
func unzipSite(zipPath, root, dest string) (int, int64, error) {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return 0, 0, fmt.Errorf("not a zip file: %w", err)
	}
	defer zr.Close()
	prefix := ""
	if root != "" {
		prefix = root + "/"
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return 0, 0, err
	}
	var files int
	var total int64
	for _, zf := range zr.File {
		name := strings.ReplaceAll(zf.Name, `\`, "/")
		if skipInZip(name) || !strings.HasPrefix(name, prefix) {
			continue
		}
		rel := strings.TrimPrefix(name, prefix)
		if rel == "" || rel == "/" {
			continue
		}
		if strings.HasPrefix(rel, "/") || path.Clean("/"+rel) != "/"+strings.TrimSuffix(rel, "/") {
			return 0, 0, fmt.Errorf("refusing %q: it points outside the site", zf.Name)
		}
		target := filepath.Join(dest, filepath.FromSlash(strings.TrimSuffix(rel, "/")))
		mode := zf.Mode()
		switch {
		case mode.IsDir() || strings.HasSuffix(rel, "/"):
			if err := os.MkdirAll(target, 0o755); err != nil {
				return 0, 0, err
			}
			continue
		case !mode.IsRegular():
			continue // links and the like
		}
		files++
		if files > siteMaxFiles {
			return 0, 0, fmt.Errorf("more than %d files", siteMaxFiles)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return 0, 0, err
		}
		n, err := writeZipFile(zf, target, siteMaxBytes-total)
		if err != nil {
			return 0, 0, fmt.Errorf("%s: %w", rel, err)
		}
		total += n
	}
	return files, total, nil
}

func writeZipFile(zf *zip.File, target string, room int64) (int64, error) {
	r, err := zf.Open()
	if err != nil {
		return 0, err
	}
	defer r.Close()
	w, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(w, io.LimitReader(r, room+1))
	if cerr := w.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > room {
		err = errors.New("the site is bigger than 4 GB unpacked")
	}
	return n, err
}

//go:build linux

package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// A client's own files (logos and images in public, print templates in views, sketches, expense attachments) move
// with it when it's migrated off pm2. The old server packs them from the pm2 app's folder into a tar.gz that it
// uploads to the backup bucket; the new server downloads it and puts the files in the backend's mounted folders.
// Both sides only ever see pre-signed URLs. Nothing on the old server is changed or removed.

// The folders copied. logs stay behind: they belong to the old server.
var clientFileDirs = []string{"public", "views", "sketches", "expenses"}

type packFilesSpec struct {
	Pm2Name  string   `json:"pm2Name"`
	PartSize int      `json:"partSize"`
	PartURLs []string `json:"partUrls"`
}

type packDeployedFilesSpec struct {
	Code      string   `json:"code"`
	Component string   `json:"component"`
	PartSize  int      `json:"partSize"`
	PartURLs  []string `json:"partUrls"`
}

func (s packDeployedFilesSpec) validate() error {
	if !reCode.MatchString(s.Code) || !reCode.MatchString(s.Component) {
		return errors.New("bad code or component")
	}
	// Same part rules as packing a pm2 app's files.
	return packFilesSpec{Pm2Name: "x", PartSize: s.PartSize, PartURLs: s.PartURLs}.validate()
}

type unpackFilesSpec struct {
	Code      string `json:"code"`
	Component string `json:"component"`
	URL       string `json:"url"`
}

func (s packFilesSpec) validate() error {
	switch {
	case !rePm2Name.MatchString(s.Pm2Name):
		return errors.New("bad pm2 app name")
	case s.PartSize < 5<<20, s.PartSize > 512<<20:
		return errors.New("bad part size")
	case len(s.PartURLs) == 0, len(s.PartURLs) > 2000:
		return errors.New("bad part list")
	}
	for _, u := range s.PartURLs {
		if !reSpacesURL.MatchString(u) {
			return errors.New("files only go to DigitalOcean Spaces")
		}
	}
	return nil
}

func (s unpackFilesSpec) validate() error {
	switch {
	case !reCode.MatchString(s.Code), !reCode.MatchString(s.Component):
		return errors.New("bad code or component")
	case !reSpacesURL.MatchString(s.URL):
		return errors.New("files only come from DigitalOcean Spaces")
	}
	return nil
}

// packLegacyFiles uploads the pm2 app's client folders as one tar.gz.
func packLegacyFiles(ctx context.Context, s packFilesSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	p, err := findPm2(ctx, s.Pm2Name)
	if err != nil {
		return err
	}
	if p.Cwd == nil || *p.Cwd == "" {
		return fmt.Errorf("pm2 doesn't report a folder for %s", s.Pm2Name)
	}
	return packDir(ctx, *p.Cwd, s.PartSize, s.PartURLs, out)
}

// packFiles uploads a deployed backend's client folders as one tar.gz, to move it to another server. Only reads.
func packFiles(ctx context.Context, s packDeployedFilesSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	return packDir(ctx, componentDir(s.Code, s.Component), s.PartSize, s.PartURLs, out)
}

// packDir streams cwd's client folders as a tar.gz to the pre-signed part URLs.
func packDir(ctx context.Context, cwd string, partSize int, partURLs []string, out io.Writer) error {
	fmt.Fprintf(out, "Packing %s from %s (read only)\n", strings.Join(clientFileDirs, ", "), cwd)

	pr, pw := io.Pipe()
	var files, size int64
	go func() {
		gz := gzip.NewWriter(pw)
		tw := tar.NewWriter(gz)
		err := func() error {
			for _, d := range clientFileDirs {
				n, b, err := tarFolder(tw, cwd, d, out)
				if err != nil {
					return err
				}
				files += n
				size += b
			}
			if err := tw.Close(); err != nil {
				return err
			}
			return gz.Close()
		}()
		pw.CloseWithError(err)
	}()

	total, parts, err := uploadStream(ctx, pr, partSize, partURLs, out)
	pr.CloseWithError(errors.New("upload stopped"))
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "\nDone: %d files (%.1f MB), %.1f MB compressed in %d part(s)\n", files, float64(size)/1e6, float64(total)/1e6, parts)
	return nil
}

// tarFolder adds cwd/dir to the archive as dir/..., without following links inside it.
func tarFolder(tw *tar.Writer, cwd, dir string, out io.Writer) (files, size int64, err error) {
	root := filepath.Join(cwd, dir)
	info, err := os.Stat(root) // the folder itself may be a link; what's inside isn't followed
	if errors.Is(err, fs.ErrNotExist) {
		fmt.Fprintf(out, "  %s: not there, skipped\n", dir)
		return 0, 0, nil
	}
	if err != nil {
		return 0, 0, err
	}
	if !info.IsDir() {
		fmt.Fprintf(out, "  %s: not a folder, skipped\n", dir)
		return 0, 0, nil
	}
	if fi, _ := os.Lstat(root); fi != nil && fi.Mode()&fs.ModeSymlink != 0 {
		if root, err = filepath.EvalSymlinks(root); err != nil {
			return 0, 0, err
		}
	}
	skipped := 0
	err = filepath.WalkDir(root, func(p string, e fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		name := path.Join(dir, filepath.ToSlash(rel))
		switch {
		case e.IsDir():
			return tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: name + "/", Mode: 0o755, ModTime: time.Now()})
		case e.Type().IsRegular():
			fi, err := e.Info()
			if err != nil {
				return err
			}
			if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o644, Size: fi.Size(), ModTime: fi.ModTime()}); err != nil {
				return err
			}
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			defer f.Close()
			if _, err := io.CopyN(tw, f, fi.Size()); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			files++
			size += fi.Size()
		default:
			skipped++ // links, sockets and the like
		}
		return nil
	})
	if err != nil {
		return files, size, err
	}
	fmt.Fprintf(out, "  %s: %d files, %.1f MB", dir, files, float64(size)/1e6)
	if skipped > 0 {
		fmt.Fprintf(out, " (%d links or special files skipped)", skipped)
	}
	fmt.Fprintln(out)
	return files, size, nil
}

// uploadStream sends r to the pre-signed part URLs, one part at a time.
func uploadStream(ctx context.Context, r io.Reader, partSize int, urls []string, out io.Writer) (int64, int, error) {
	buf := make([]byte, partSize)
	var total int64
	parts := 0
	for {
		n, rerr := io.ReadFull(r, buf)
		if n > 0 {
			if parts >= len(urls) {
				return total, parts, fmt.Errorf("the files are bigger than %d MB", len(urls)*partSize>>20)
			}
			if err := uploadPart(ctx, urls[parts], buf[:n]); err != nil {
				return total, parts, fmt.Errorf("uploading part %d: %w", parts+1, err)
			}
			parts++
			total += int64(n)
			fmt.Fprintf(out, "Part %d uploaded (%.1f MB so far)\n", parts, float64(total)/1e6)
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			return total, parts, nil
		}
		if rerr != nil {
			return total, parts, fmt.Errorf("packing the files: %w", rerr)
		}
	}
}

// unpackFiles replaces the backend's client folders with the archive's. Everything is unpacked to the side first,
// so a broken download changes nothing; then each folder's contents are swapped in place, which keeps the folders
// the running container has mounted.
func unpackFiles(ctx context.Context, s unpackFilesSpec, out io.Writer) error {
	if err := s.validate(); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		return errors.New("bad download link")
	}
	res, err := http.DefaultClient.Do(req)
	// net/http errors quote the URL, and a pre-signed URL is a credential: keep only the cause.
	var uerr *url.Error
	if errors.As(err, &uerr) {
		err = uerr.Err
	}
	if err != nil {
		return fmt.Errorf("downloading the files: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
		return fmt.Errorf("downloading the files: status %d: %s", res.StatusCode, bytes.TrimSpace(body))
	}
	gz, err := gzip.NewReader(bufio.NewReaderSize(res.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("the download isn't a tar.gz: %w", err)
	}
	return unpackInto(ctx, s.Code, s.Component, tar.NewReader(gz), out)
}

// unpackInto puts a tar of client folders (public, views, sketches, expenses) in place of the component's own: each
// folder in the archive replaces the one there, and folders it doesn't have are left alone.
func unpackInto(ctx context.Context, code, component string, tr *tar.Reader, out io.Writer) error {
	if err := ensureDataDirs(code, component); err != nil {
		return fmt.Errorf("creating folders: %w", err)
	}
	base := componentDir(code, component)
	incoming := filepath.Join(base, ".incoming")
	if err := os.RemoveAll(incoming); err != nil {
		return err
	}
	defer os.RemoveAll(incoming)

	allowed := map[string]bool{}
	for _, d := range clientFileDirs {
		allowed[d] = true
	}
	seen := map[string]bool{}
	var files, size int64
	fmt.Fprintf(out, "Unpacking into %s\n", base)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("reading the archive: %w", err)
		}
		name := path.Clean(strings.TrimSuffix(h.Name, "/"))
		top, _, _ := strings.Cut(name, "/")
		if path.IsAbs(name) || name == ".." || strings.HasPrefix(name, "../") || !allowed[top] {
			return fmt.Errorf("the archive has an unexpected entry %q", h.Name)
		}
		seen[top] = true
		dst := filepath.Join(incoming, filepath.FromSlash(name))
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(dst, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return err
			}
			n, err := io.CopyN(f, tr, h.Size)
			cerr := f.Close()
			if err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			if cerr != nil {
				return cerr
			}
			_ = os.Chtimes(dst, h.ModTime, h.ModTime)
			files++
			size += n
		}
	}
	fmt.Fprintf(out, "Unpacked %d files (%.1f MB)\n", files, float64(size)/1e6)

	for _, d := range clientFileDirs {
		if !seen[d] {
			fmt.Fprintf(out, "  %s: not in the archive, left as it is\n", d)
			continue
		}
		target := filepath.Join(base, d)
		entries, err := os.ReadDir(target)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if err := os.RemoveAll(filepath.Join(target, e.Name())); err != nil {
				return err
			}
		}
		src := filepath.Join(incoming, d)
		entries, err = os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if err := os.Rename(filepath.Join(src, e.Name()), filepath.Join(target, e.Name())); err != nil {
				return err
			}
		}
		if err := filepath.WalkDir(target, func(p string, _ fs.DirEntry, werr error) error {
			if werr != nil {
				return werr
			}
			return os.Lchown(p, appUID, appUID)
		}); err != nil {
			return fmt.Errorf("handing %s to the app's user: %w", d, err)
		}
		fmt.Fprintf(out, "  %s: replaced\n", d)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	fmt.Fprintln(out, "\nDone")
	return nil
}

// copyLegacyFilesSpec: copying a pm2 app's client folders into a deployment's backend on the same machine (a local
// machine moving to containers in place). The pm2 app's folder is only read.
type copyLegacyFilesSpec struct {
	Pm2Name   string `json:"pm2Name"`
	Code      string `json:"code"`
	Component string `json:"component"`
}

func copyLegacyFiles(ctx context.Context, s copyLegacyFilesSpec, out io.Writer) error {
	if !reCode.MatchString(s.Code) || !reCode.MatchString(s.Component) {
		return errors.New("bad deployment or component")
	}
	// Only reads the app's folder, so a pm2 for Windows app counts too (through /mnt/c).
	p, err := findPm2Any(ctx, s.Pm2Name)
	if err != nil {
		return err
	}
	dir := appDir(p)
	if dir == "" {
		return fmt.Errorf("pm2 doesn't report a folder for %s", s.Pm2Name)
	}
	fmt.Fprintf(out, "Copying from %s\n", dir)
	pr, pw := io.Pipe()
	go func() {
		tw := tar.NewWriter(pw)
		var err error
		for _, d := range clientFileDirs {
			if _, _, err = tarFolder(tw, dir, d, out); err != nil {
				break
			}
		}
		if err == nil {
			err = tw.Close()
		}
		pw.CloseWithError(err)
	}()
	err = unpackInto(ctx, s.Code, s.Component, tar.NewReader(pr), out)
	pr.CloseWithError(err)
	return err
}

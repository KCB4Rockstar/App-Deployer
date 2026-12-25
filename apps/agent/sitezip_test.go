package main

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
)

func writeTestZip(t *testing.T, files map[string]string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "site.zip")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		w.Write([]byte(body))
	}
	zw.Close()
	f.Close()
	return p
}

func TestUnzipSiteTakesTheRootFolder(t *testing.T) {
	z := writeTestZip(t, map[string]string{
		"my-site/dist/index.html":    "<h1>hi</h1>",
		"my-site/dist/assets/app.js": "x",
		"my-site/README.md":          "not the site",
		"__MACOSX/my-site/._index":   "junk",
		"my-site/dist/.DS_Store":     "junk",
	})
	dest := filepath.Join(t.TempDir(), "out")
	n, _, err := unzipSite(z, "my-site/dist", dest)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("%d files", n)
	}
	if _, err := os.Stat(filepath.Join(dest, "assets", "app.js")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dest, "README.md")); err == nil {
		t.Fatal("took a file outside the root")
	}
}

func TestUnzipSiteRefusesEscapes(t *testing.T) {
	for _, bad := range []string{"../evil.html", "a/../../evil.html", "/etc/evil"} {
		z := writeTestZip(t, map[string]string{"index.html": "ok", bad: "x"})
		if _, _, err := unzipSite(z, "", filepath.Join(t.TempDir(), "out")); err == nil {
			t.Fatalf("%s was let through", bad)
		}
	}
}

package main

import (
	"strings"
	"testing"
	"text/template"
	"time"
)

type tplCrumb struct{ Link, Text string }
type tplItem struct {
	Name, URL string
	IsDir     bool
}

func (tplItem) HumanSize() string { return "1.0 kB" }
func (tplItem) HumanModTime(layout string) string {
	return time.Date(2026, 12, 20, 9, 30, 0, 0, time.UTC).Format(layout)
}

// What Caddy's browse context gives the template, as far as it uses it (see browsetpl.go).
type tplCtx struct {
	Path              string
	CanGoUp           bool
	NumDirs, NumFiles int
	Items             []tplItem
	crumbs            []tplCrumb
}

func (c tplCtx) Breadcrumbs() []tplCrumb { return c.crumbs }

func renderBrowse(t *testing.T, ctx tplCtx) string {
	t.Helper()
	tpl, err := template.New("browse").Option("missingkey=zero").Parse(browseTemplate("/IW3-usermaps"))
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	if err := tpl.Execute(&b, ctx); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func TestBrowseTemplateSaysTheRealPath(t *testing.T) {
	out := renderBrowse(t, tplCtx{
		Path: "/maps/new", CanGoUp: true, NumDirs: 1, NumFiles: 1,
		Items:  []tplItem{{Name: "a<b>", URL: "./a%3Cb%3E/", IsDir: true}, {Name: "x.zip", URL: "./x.zip"}},
		crumbs: []tplCrumb{{"../../", "/"}, {"../", "maps"}, {"", "new"}},
	})
	for _, want := range []string{
		"<title>/IW3-usermaps/maps/new</title>",
		`<a href="/IW3-usermaps/">/IW3-usermaps</a><a href="../">/maps</a><a href="./">/new</a>/</h1>`,
		"a&lt;b&gt;/", `<a href="..">../</a>`, "2026-12-20 09:30", "1 folder, 1 file",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in:\n%s", want, out)
		}
	}
}

func TestBrowseTemplateAtItsRoot(t *testing.T) {
	out := renderBrowse(t, tplCtx{Path: "/", NumFiles: 2, crumbs: []tplCrumb{{"", "/"}}})
	if !strings.Contains(out, "<title>/IW3-usermaps</title>") || strings.Contains(out, `href=".."`) || !strings.Contains(out, "0 folders, 2 files") {
		t.Errorf("unexpected root listing:\n%s", out)
	}
}

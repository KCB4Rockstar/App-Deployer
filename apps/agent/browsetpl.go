package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// The file list Caddy shows for a virtual directory with a listing. Caddy's own list titles a page with the path it
// sees, which has the directory's URL path stripped off (a listing of /IW3-usermaps/maps/ said "/maps"). This one has
// the directory's path written in, so the title and the breadcrumbs say where you are. Caddy renders it with Go's
// text/template (no automatic escaping, so names go through html) and its browse context: .Path, .CanGoUp, .Items,
// .NumDirs, .NumFiles and .Breadcrumbs, whose first crumb is the root ("/") and whose links are relative ("../").
//
// prefix has passed reURLPath (letters, digits and ._~- between slashes), so it can't break out of the string.
const browseTemplateText = `<!DOCTYPE html>
{{- $base := "@PREFIX@"}}
{{- $here := $base}}{{if ne .Path "/"}}{{$here = printf "%s%s" $base .Path}}{{end}}
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{html $here}}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:0;color:#1f2328;background:#fff}
header{padding:20px 24px;border-bottom:1px solid #d0d7de}
h1{font-size:18px;margin:0;font-weight:600;word-break:break-all}
h1 a{color:inherit;text-decoration:none}h1 a:hover{text-decoration:underline}
p.meta{margin:4px 0 0;color:#656d76;font-size:13px}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:6px 24px;border-bottom:1px solid #eaeef2}
th{font-size:12px;color:#656d76;font-weight:500}
td.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}header,th,td{border-color:#30363d}a{color:#4493f8}p.meta,th{color:#8d96a0}}
</style>
</head>
<body>
<header>
<h1><a href="{{html $base}}/">{{html $base}}</a>{{range $i, $c := .Breadcrumbs}}{{if $i}}<a href="{{if $c.Link}}{{html $c.Link}}{{else}}./{{end}}">/{{html $c.Text}}</a>{{end}}{{end}}/</h1>
<p class="meta">{{.NumDirs}} folder{{if ne .NumDirs 1}}s{{end}}, {{.NumFiles}} file{{if ne .NumFiles 1}}s{{end}}</p>
</header>
<table>
<thead><tr><th>Name</th><th class="n">Size</th><th class="n">Modified</th></tr></thead>
<tbody>
{{- if .CanGoUp}}
<tr><td><a href="..">../</a></td><td class="n"></td><td class="n"></td></tr>
{{- end}}
{{- range .Items}}
<tr><td><a href="{{html .URL}}">{{html .Name}}{{if .IsDir}}/{{end}}</a></td><td class="n">{{if not .IsDir}}{{.HumanSize}}{{end}}</td><td class="n">{{.HumanModTime "2006-01-02 15:04"}}</td></tr>
{{- end}}
</tbody>
</table>
</body>
</html>
`

// browseTemplate is the listing template for a virtual directory at prefix (such as /IW3-usermaps).
func browseTemplate(prefix string) string {
	return strings.Replace(browseTemplateText, "@PREFIX@", prefix, 1)
}

// browseTemplateName is the template's file name in Caddy's run folder (/opt/deployer/caddy/run on the server,
// /run/caddy in Caddy's container), one per directory path.
func browseTemplateName(prefix string) string {
	h := sha256.Sum256([]byte(prefix))
	return "browse-" + hex.EncodeToString(h[:6]) + ".html"
}

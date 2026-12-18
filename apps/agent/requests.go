//go:build linux

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// readRequestStats: how many requests each hostname on the server got, minute by minute, with status classes,
// bytes sent and response times, read from the access logs since the dashboard last asked. Only counts leave the
// server, never the log lines (no IPs, paths or user agents).
//
//   Caddy (servers the dashboard runs): its access log is switched on here, written to /opt/deployer/caddy/run.
//   nginx (old pm2 servers): the access logs its config already writes are read as they are; nothing in nginx is
//   changed. A log whose format has no $host is only attributed to a hostname when one server block alone writes it.
//
// The first read of a log starts at its end: only requests from then on are counted.

const (
	reqReadMax        = 64 << 20 // per log per call; more than that and the middle is skipped
	caddyAccessLog    = "/opt/deployer/caddy/run/access.log"
	caddyAccessLogger = "vecaccess"
)

type requestStatsSpec struct {
	Cursors map[string]string `json:"cursors"` // log path -> what the last call returned
}

type reqBucket struct {
	Minute int64   `json:"minute"` // unix seconds, start of the minute
	Host   string  `json:"host"`   // "" when the log doesn't say
	Source string  `json:"source"` // caddy | nginx
	N      int64   `json:"n"`
	S3     int64   `json:"s3"`
	S4     int64   `json:"s4"`
	S5     int64   `json:"s5"`
	Bytes  int64   `json:"bytes"`
	MsSum  float64 `json:"msSum"`
	MsMax  float64 `json:"msMax"`
	Timed  int64   `json:"timed"` // requests with a response time in the log
}

type reqSource struct {
	Kind    string   `json:"kind"`
	Path    string   `json:"path"`
	Hosts   []string `json:"hosts"` // server_names whose blocks write this log
	HasHost bool     `json:"hasHost"`
	HasTime bool     `json:"hasTime"`
	Skipped bool     `json:"skipped"`
	Error   string   `json:"error,omitempty"`
}

type reqStats struct {
	Buckets []*reqBucket      `json:"buckets"`
	Cursors map[string]string `json:"cursors"`
	Sources []reqSource       `json:"sources"`
	// Bytes received and sent by the server's network interfaces since boot (all traffic, not only HTTP).
	NetRx int64 `json:"netRx"`
	NetTx int64 `json:"netTx"`
}

type reqLine struct {
	at      time.Time
	host    string
	status  int
	bytes   int64
	ms      float64
	hasTime bool
}

func readRequestStats(ctx context.Context, s requestStatsSpec) (map[string]string, error) {
	out := reqStats{Buckets: []*reqBucket{}, Cursors: map[string]string{}, Sources: []reqSource{}}
	buckets := map[string]*reqBucket{}
	add := func(source string, l reqLine) {
		m := l.at.Unix() / 60 * 60
		key := fmt.Sprintf("%d|%s|%s", m, l.host, source)
		b := buckets[key]
		if b == nil {
			b = &reqBucket{Minute: m, Host: l.host, Source: source}
			buckets[key] = b
			out.Buckets = append(out.Buckets, b)
		}
		b.N++
		switch {
		case l.status >= 500:
			b.S5++
		case l.status >= 400:
			b.S4++
		case l.status >= 300:
			b.S3++
		}
		b.Bytes += l.bytes
		if l.hasTime {
			b.Timed++
			b.MsSum += l.ms
			b.MsMax = max(b.MsMax, l.ms)
		}
	}

	if _, err := os.Stat("/opt/deployer/caddy/run/admin.sock"); err == nil {
		src := reqSource{Kind: "caddy", Path: caddyAccessLog, Hosts: []string{}, HasHost: true, HasTime: true}
		if err := ensureCaddyAccessLog(ctx); err != nil {
			src.Error = "switching on Caddy's access log: " + err.Error()
		} else if err := readAccessLog(caddyAccessLog, s.Cursors[caddyAccessLog], &src, out.Cursors, parseCaddyLine, func(l reqLine) { add("caddy", l) }); err != nil && !errors.Is(err, os.ErrNotExist) {
			src.Error = err.Error()
		}
		out.Sources = append(out.Sources, src)
	}

	for _, nl := range nginxAccessLogs() {
		src := reqSource{Kind: "nginx", Path: nl.path, Hosts: nl.hosts, HasHost: nl.format.hasHost, HasTime: nl.format.hasTime}
		// A log only one server block writes belongs to that block's first name.
		only := ""
		if !nl.format.hasHost && nl.single && len(nl.hosts) > 0 {
			only = nl.hosts[0]
		}
		parse := func(line string) (reqLine, bool) {
			l, ok := nl.format.parse(line)
			if ok && l.host == "" {
				l.host = only
			}
			if ok && l.host == "" {
				// Shared log without the hostname: counted under the log file, so they still show up somewhere.
				l.host = "log:" + nl.path
			}
			return l, ok
		}
		if err := readAccessLog(nl.path, s.Cursors[nl.path], &src, out.Cursors, parse, func(l reqLine) { add("nginx", l) }); err != nil && !errors.Is(err, os.ErrNotExist) {
			src.Error = err.Error()
		}
		out.Sources = append(out.Sources, src)
	}

	out.NetRx, out.NetTx = netCounters()
	b, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	return map[string]string{"stats": string(b)}, nil
}

// readAccessLog reads whole lines after the cursor (inode:offset) and hands each parsed one to `add`.
func readAccessLog(path, cursor string, src *reqSource, cursors map[string]string, parse func(string) (reqLine, bool), add func(reqLine)) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("not a plain file")
	}
	var inode uint64
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		inode = st.Ino
	}
	size := info.Size()
	start := size // first read: from now on
	if ino, off, ok := strings.Cut(cursor, ":"); ok {
		i, e1 := strconv.ParseUint(ino, 10, 64)
		o, e2 := strconv.ParseInt(off, 10, 64)
		if e1 == nil && e2 == nil && i == inode && o <= size {
			start = o
		} else if e1 == nil && e2 == nil {
			start = 0 // rotated: the new file from its start
		}
	}
	if size-start > reqReadMax {
		start = size - reqReadMax
		src.Skipped = true
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return err
	}
	r := bufio.NewReaderSize(io.LimitReader(f, size-start), 1<<20)
	pos := start
	skippedPartial := src.Skipped // after a skip, the first line is likely cut
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			break // a line still being written (no newline yet) is read next time
		}
		pos += int64(len(line))
		if skippedPartial {
			skippedPartial = false
			continue
		}
		if l, ok := parse(strings.TrimRight(line, "\r\n")); ok {
			add(l)
		}
	}
	cursors[path] = fmt.Sprintf("%d:%d", inode, pos)
	return nil
}

// ---- Caddy

func ensureCaddyAccessLog(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	b, status, err := caddy(ctx, http.MethodGet, "/config/logging", nil)
	if err != nil {
		return err
	}
	logging := map[string]any{}
	if status == http.StatusOK && strings.TrimSpace(string(b)) != "null" {
		if err := json.Unmarshal(b, &logging); err != nil {
			return err
		}
	}
	logs, _ := logging["logs"].(map[string]any)
	if logs == nil {
		logs = map[string]any{}
	}
	if _, ok := logs[caddyAccessLogger]; !ok {
		logs[caddyAccessLogger] = map[string]any{
			"writer":  map[string]any{"output": "file", "filename": "/run/caddy/access.log", "roll_size_mb": 50, "roll_keep": 2, "roll_keep_days": 3},
			"encoder": map[string]any{"format": "json"},
			"include": []string{"http.log.access." + caddyAccessLogger},
		}
		logging["logs"] = logs
		if _, st, err := caddy(ctx, http.MethodPost, "/config/logging", logging); err != nil || st >= 300 {
			return fmt.Errorf("setting the log (%d): %v", st, err)
		}
	}
	b, status, err = caddy(ctx, http.MethodGet, "/config/apps/http/servers/deployer/logs", nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK || strings.TrimSpace(string(b)) == "null" || !strings.Contains(string(b), caddyAccessLogger) {
		if _, st, err := caddy(ctx, http.MethodPost, "/config/apps/http/servers/deployer/logs", map[string]any{"default_logger_name": caddyAccessLogger}); err != nil || st >= 300 {
			return fmt.Errorf("pointing the server at the log (%d): %v", st, err)
		}
	}
	return nil
}

func parseCaddyLine(line string) (reqLine, bool) {
	var e struct {
		Ts       float64 `json:"ts"`
		Status   int     `json:"status"`
		Size     int64   `json:"size"`
		Duration float64 `json:"duration"`
		Request  struct {
			Host string `json:"host"`
		} `json:"request"`
	}
	if json.Unmarshal([]byte(line), &e) != nil || e.Ts == 0 {
		return reqLine{}, false
	}
	return reqLine{
		at:      time.Unix(0, int64(e.Ts*1e9)),
		host:    cleanHost(e.Request.Host),
		status:  e.Status,
		bytes:   e.Size,
		ms:      e.Duration * 1000,
		hasTime: true,
	}, true
}

// ---- nginx

type nginxLog struct {
	path   string
	format *nginxFormat
	hosts  []string
	single bool // written by exactly one server block
}

const combinedFormat = `$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"`

var (
	reLogFormat = regexp.MustCompile(`(?s)log_format\s+(\S+)\s+((?:escape=\S+\s+)?(?:'[^']*'\s*|"[^"]*"\s*)+);`)
	reAccessLog = regexp.MustCompile(`(?m)^\s*access_log\s+([^;]+);`)
	reQuoted    = regexp.MustCompile(`'([^']*)'|"([^"]*)"`)
	reVar       = regexp.MustCompile(`\$\{?([a-z_0-9]+)\}?`)
)

// nginxAccessLogs finds the access logs nginx writes and which server blocks write each, from its config files.
func nginxAccessLogs() []nginxLog {
	files := []string{"/etc/nginx/nginx.conf"}
	more, _ := filepath.Glob("/etc/nginx/conf.d/*.conf")
	files = append(files, more...)
	sites, _ := filepath.Glob("/etc/nginx/sites-enabled/*")
	files = append(files, sites...)
	formats := map[string]string{"combined": combinedFormat}
	var httpLevel []logUse
	var blockLevel []logUse
	blocksPerPath := map[string]int{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		src := nginxComment.ReplaceAllString(string(b), "")
		for _, m := range reLogFormat.FindAllStringSubmatch(src, -1) {
			var parts []string
			for _, q := range reQuoted.FindAllStringSubmatch(m[2], -1) {
				parts = append(parts, q[1]+q[2])
			}
			formats[m[1]] = strings.Join(parts, "")
		}
		blocks := serverBlocks(src)
		outside := src
		for _, blk := range blocks {
			outside = strings.Replace(outside, blk, "", 1)
			site := parseServerBlock(f, blk)
			host := ""
			for _, n := range site.ServerNames {
				if n != "_" && n != "localhost" {
					host = n
					break
				}
			}
			seen := map[string]bool{}
			for _, a := range reAccessLog.FindAllStringSubmatch(blk, -1) {
				p, fmtName := accessLogArgs(a[1])
				if p == "" || seen[p] {
					continue
				}
				seen[p] = true
				blockLevel = append(blockLevel, logUse{p, fmtName, host})
				blocksPerPath[p]++
			}
		}
		if strings.HasSuffix(f, "nginx.conf") {
			for _, a := range reAccessLog.FindAllStringSubmatch(outside, -1) {
				if p, fmtName := accessLogArgs(a[1]); p != "" {
					httpLevel = append(httpLevel, logUse{p, fmtName, ""})
				}
			}
		}
	}
	if len(httpLevel) == 0 {
		httpLevel = append(httpLevel, logUse{"/var/log/nginx/access.log", "combined", ""})
	}
	byPath := map[string]*nginxLog{}
	var out []nginxLog
	addUse := func(u logUse) {
		l := byPath[u.path]
		if l == nil {
			f := formats[u.format]
			if f == "" {
				f = combinedFormat
			}
			l = &nginxLog{path: u.path, format: compileNginxFormat(f), hosts: []string{}}
			byPath[u.path] = l
		}
		if u.host != "" {
			l.hosts = append(l.hosts, u.host)
		}
	}
	for _, u := range blockLevel {
		addUse(u)
	}
	for _, u := range httpLevel {
		addUse(u)
	}
	for p, l := range byPath {
		l.single = blocksPerPath[p] == 1 && !containsUse(httpLevel, p)
		out = append(out, *l)
	}
	return out
}

// logUse: one access_log line: its file, format name, and the server block's first name (none at http level).
type logUse struct{ path, format, host string }

func containsUse(xs []logUse, path string) bool {
	for _, x := range xs {
		if x.path == path {
			return true
		}
	}
	return false
}

// accessLogArgs: the path and format name of `access_log path [format] [params]`, or "" for off/syslog/variables.
func accessLogArgs(s string) (string, string) {
	f := strings.Fields(s)
	if len(f) == 0 || f[0] == "off" || strings.HasPrefix(f[0], "syslog:") || strings.Contains(f[0], "$") || !strings.HasPrefix(f[0], "/") {
		return "", ""
	}
	name := "combined"
	if len(f) > 1 && !strings.Contains(f[1], "=") {
		name = f[1]
	}
	return filepath.Clean(f[0]), name
}

type nginxFormat struct {
	re      *regexp.Regexp
	vars    []string
	hasHost bool
	hasTime bool
}

// compileNginxFormat turns a log_format into a regexp with one group per variable.
func compileNginxFormat(f string) *nginxFormat {
	var sb strings.Builder
	var vars []string
	sb.WriteString("^")
	last := 0
	for _, loc := range reVar.FindAllStringSubmatchIndex(f, -1) {
		lit := f[last:loc[0]]
		sb.WriteString(regexp.QuoteMeta(lit))
		name := f[loc[2]:loc[3]]
		vars = append(vars, name)
		switch {
		case strings.HasSuffix(lit, `"`):
			sb.WriteString(`([^"]*)`)
		case strings.HasSuffix(lit, "["):
			sb.WriteString(`([^\]]*)`)
		default:
			sb.WriteString(`(\S*)`)
		}
		last = loc[1]
	}
	sb.WriteString(regexp.QuoteMeta(f[last:]))
	nf := &nginxFormat{vars: vars}
	nf.re, _ = regexp.Compile(sb.String())
	for _, v := range vars {
		switch v {
		case "host", "http_host", "server_name":
			nf.hasHost = true
		case "request_time", "upstream_response_time":
			nf.hasTime = true
		}
	}
	return nf
}

func (nf *nginxFormat) parse(line string) (reqLine, bool) {
	if nf.re == nil {
		return reqLine{}, false
	}
	m := nf.re.FindStringSubmatch(line)
	if m == nil {
		return reqLine{}, false
	}
	l := reqLine{at: time.Now()}
	gotStatus := false
	for i, v := range nf.vars {
		val := m[i+1]
		switch v {
		case "status":
			l.status, _ = strconv.Atoi(val)
			gotStatus = true
		case "body_bytes_sent", "bytes_sent":
			if n, err := strconv.ParseInt(val, 10, 64); err == nil {
				l.bytes = n
			}
		case "time_local":
			if t, err := time.Parse("02/Jan/2006:15:04:05 -0700", val); err == nil {
				l.at = t
			}
		case "time_iso8601":
			if t, err := time.Parse(time.RFC3339, val); err == nil {
				l.at = t
			}
		case "host", "http_host", "server_name":
			if l.host == "" {
				l.host = cleanHost(val)
			}
		case "request_time":
			if s, err := strconv.ParseFloat(val, 64); err == nil {
				l.ms, l.hasTime = s*1000, true
			}
		case "upstream_response_time":
			if !l.hasTime {
				if s, err := strconv.ParseFloat(strings.Split(val, ",")[0], 64); err == nil {
					l.ms, l.hasTime = s*1000, true
				}
			}
		}
	}
	return l, gotStatus
}

func cleanHost(h string) string {
	h = strings.ToLower(strings.TrimSpace(h))
	if i := strings.LastIndexByte(h, ':'); i > 0 && !strings.Contains(h[i:], "]") {
		h = h[:i]
	}
	if h == "-" || h == "_" || len(h) > 253 {
		return ""
	}
	return h
}

// netCounters sums bytes received and sent on every interface but loopback, from /proc/net/dev.
func netCounters() (rx, tx int64) {
	b, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		name = strings.TrimSpace(name)
		if name == "lo" || strings.HasPrefix(name, "veth") || strings.HasPrefix(name, "br-") || name == "docker0" {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 9 {
			continue
		}
		r, _ := strconv.ParseInt(f[0], 10, 64)
		t, _ := strconv.ParseInt(f[8], 10, 64)
		rx += r
		tx += t
	}
	return rx, tx
}

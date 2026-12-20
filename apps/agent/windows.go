//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Windows, seen from an agent in WSL (from 0.14.0). The agent runs Windows programs through WSL's interop (as a WSL
// terminal does): Windows' own Postgres programs for a database Windows serves, netstat and taskkill to free a port
// local network access needs, and the firewall (winfirewall.go). Reading pm2 for Windows's apps went in 0.39.0.

const (
	winCmd      = "/mnt/c/Windows/System32/cmd.exe"
	winNetstat  = "/mnt/c/Windows/System32/NETSTAT.EXE"
	winTasks    = "/mnt/c/Windows/System32/tasklist.exe"
	winTaskkill = "/mnt/c/Windows/System32/taskkill.exe"
	winNetsh    = "/mnt/c/Windows/System32/netsh.exe"
	winTimeout  = 20 * time.Second
)

// interopSocket is the socket WSL's interop runs Windows programs through. A service started by systemd doesn't
// inherit WSL_INTEROP from a terminal, so the newest socket under /run/WSL is used.
func interopSocket() string {
	if s := os.Getenv("WSL_INTEROP"); s != "" {
		return s
	}
	socks, _ := filepath.Glob("/run/WSL/*_interop")
	sort.Slice(socks, func(i, j int) bool {
		a, _ := os.Stat(socks[i])
		b, _ := os.Stat(socks[j])
		return a != nil && b != nil && a.ModTime().After(b.ModTime())
	})
	if len(socks) == 0 {
		return ""
	}
	return socks[0]
}

// onWSL: this Linux is WSL with Windows interop turned on, and Windows' C: drive is mounted.
func onWSL() bool {
	for _, f := range []string{"/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late"} {
		if _, err := os.Stat(f); err == nil {
			_, err := os.Stat(winCmd)
			return err == nil
		}
	}
	return false
}

// winRun runs a Windows program through interop, from C:\ (cmd.exe refuses a WSL folder as its working folder).
func winRun(ctx context.Context, name string, args ...string) ([]byte, error) {
	return winRunFor(ctx, winTimeout, name, args...)
}

func winRunFor(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	sock := interopSocket()
	if sock == "" {
		return nil, fmt.Errorf("WSL's interop socket isn't there (/run/WSL)")
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = "/mnt/c/"
	cmd.Env = append(os.Environ(), "WSL_INTEROP="+sock)
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.Output()
	if ee, ok := err.(*exec.ExitError); ok && len(ee.Stderr) > 0 {
		return out, fmt.Errorf("%s: %s", err, strings.TrimSpace(string(ee.Stderr)))
	}
	return out, err
}

// winEcho expands Windows environment variables (cmd.exe's %NAME%) for the interop user. An unset one comes back as
// "%NAME%", returned as "".
func winEcho(ctx context.Context, names ...string) (map[string]string, error) {
	parts := make([]string, len(names))
	for i, n := range names {
		parts[i] = "%" + n + "%"
	}
	out, err := winRun(ctx, winCmd, "/d", "/c", "echo "+strings.Join(parts, ";"))
	if err != nil {
		return nil, err
	}
	vals := strings.Split(strings.TrimSpace(strings.ReplaceAll(string(out), "\r", "")), ";")
	m := map[string]string{}
	for i, n := range names {
		if i < len(vals) && vals[i] != "%"+n+"%" {
			m[n] = vals[i]
		}
	}
	return m, nil
}

var reWinPath = regexp.MustCompile(`^([A-Za-z]):[\\/](.*)$`)

// linuxPath is where a Windows path (C:\Users\x\app\out.log) is under WSL's drive mounts, or "".
func linuxPath(win string) string {
	m := reWinPath.FindStringSubmatch(strings.TrimSpace(win))
	if m == nil {
		return ""
	}
	return "/mnt/" + strings.ToLower(m[1]) + "/" + strings.ReplaceAll(m[2], `\`, "/")
}

// winListening maps Windows process ids to the TCP ports they listen on (IPv4 and IPv6), from netstat.
func winListening(ctx context.Context) map[int][]int {
	ports := map[int][]int{}
	out, err := winRun(ctx, winNetstat, "-ano")
	if err != nil {
		return ports
	}
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Fields(line)
		if len(f) != 5 || f[0] != "TCP" || f[3] != "LISTENING" {
			continue
		}
		pid, err1 := strconv.Atoi(f[4])
		i := strings.LastIndex(f[1], ":")
		port, err2 := strconv.Atoi(f[1][i+1:])
		if err1 == nil && err2 == nil && i >= 0 {
			ports[pid] = append(ports[pid], port)
		}
	}
	return ports
}

// winPgTool finds the newest Postgres client program installed on Windows (psql.exe, pg_dump.exe), for databases
// the Windows apps use: Windows' own Postgres answers on its localhost, which WSL can't reach.
func winPgTool(name string) (string, error) {
	paths, _ := filepath.Glob("/mnt/c/Program Files/PostgreSQL/*/bin/" + name + ".exe")
	sort.Slice(paths, func(i, j int) bool { return pgVersionOf(paths[i]) > pgVersionOf(paths[j]) })
	if len(paths) == 0 {
		return "", fmt.Errorf("%s.exe isn't installed on Windows (C:\\Program Files\\PostgreSQL\\<version>\\bin)", name)
	}
	return paths[0], nil
}

// Arguments that go into cmd.exe's command line for a Windows Postgres program: no spaces, quotes or anything cmd
// treats specially (the SQL is written without spaces, e.g. select(1)).
var reWinPgArg = regexp.MustCompile(`^[A-Za-z0-9_.:=/(),-]+$`)

// pgCommand runs a Postgres client program for c: Linux's, or Windows' through interop for a Windows app's database.
// The password never goes on a command line. Linux's programs get it in their environment. For Windows', the
// environment doesn't carry it across from WSL (WSLENV didn't pass it: "no password supplied"), so cmd.exe reads it
// from its input (set /p, which takes the text as it is) and starts the program with it set.
func (c dbConn) pgCommand(ctx context.Context, tool string, args ...string) (*exec.Cmd, error) {
	if !c.windows {
		path, err := pgTool(tool)
		if err != nil {
			return nil, err
		}
		cmd := exec.CommandContext(ctx, path, args...)
		cmd.Env = c.env()
		return cmd, nil
	}
	path, err := winPgTool(tool)
	if err != nil {
		return nil, err
	}
	sock := interopSocket()
	if sock == "" {
		return nil, fmt.Errorf("WSL's interop socket isn't there (/run/WSL)")
	}
	if strings.ContainsAny(c.password, "\r\n") {
		return nil, errors.New("the database password in the .env spans lines, which can't be handed to Windows")
	}
	for _, a := range args {
		if !reWinPgArg.MatchString(a) {
			return nil, fmt.Errorf("can't pass %q to a Windows program", a)
		}
	}
	// Never wait at a password prompt: on Windows it reads the console, which nothing answers, so the program would
	// just hang until it's killed. Without a usable password it fails at once and says why.
	//
	// Postgres's programs find themselves (and each other) from the name they were started with; started as
	// /mnt/c/..., Windows can't resolve that ("could not find a "psql.exe" to execute"). Started by their bare name
	// from their own folder (cmd looks there first), they find themselves there.
	line := "set /p PGPASSWORD= & " + filepath.Base(path) + " --no-password " + strings.Join(args, " ")
	cmd := exec.CommandContext(ctx, winCmd, "/d", "/c", line)
	cmd.Dir = filepath.Dir(path)
	cmd.Stdin = strings.NewReader(c.password + "\r\n")
	// Not secret, so the environment is fine for these; if WSL drops them the defaults apply.
	wslenv := "PGSSLMODE/u:PGCONNECT_TIMEOUT/u"
	if v := os.Getenv("WSLENV"); v != "" {
		wslenv = v + ":" + wslenv
	}
	env := []string{"WSL_INTEROP=" + sock, "WSLENV=" + wslenv, "PGSSLMODE=" + c.sslmode, "PGCONNECT_TIMEOUT=10"}
	for _, e := range os.Environ() {
		if !strings.HasPrefix(e, "PGPASSWORD=") {
			env = append(env, e)
		}
	}
	cmd.Env = env
	return cmd, nil
}

// winPgDumpVersion reports Windows' pg_dump, for databases Windows' own Postgres serves.
func winPgDumpVersion(ctx context.Context) *string {
	p, err := winPgTool("pg_dump")
	if err != nil {
		return nil
	}
	out, err := winRun(ctx, p, "--version")
	if err != nil {
		return nil
	}
	return strPtr(strings.TrimSpace(string(out)) + " (Windows)")
}

// anyPgDumpVersion is the pg_dump backups here use: Linux's, or else Windows' when this is WSL.
func anyPgDumpVersion(ctx context.Context) *string {
	if v := pgDumpVersion(ctx); v != nil || !onWSL() {
		return v
	}
	return winPgDumpVersion(ctx)
}

// windowsPostgres: inside WSL, a database on this machine that no Linux Postgres serves (no socket for its port in
// /var/run/postgresql) is Windows' own Postgres: a deployment's settings say localhost, which mirrored networking
// makes Windows' localhost.
func windowsPostgres(c dbConn) bool {
	if !onWSL() || !isThisMachine(c.host) {
		return false
	}
	_, err := os.Stat(fmt.Sprintf("/var/run/postgresql/.s.PGSQL.%d", c.port))
	return err != nil
}

// Windows' Postgres programs read and write files in this folder (C:\ProgramData\deployer\tmp): SQL too long or too
// spaced for cmd.exe's command line, and the dump a staging copy is made from, which so never crosses into WSL.
const (
	winTmp      = "/mnt/c/ProgramData/deployer/tmp"
	winTmpOnWin = "C:/ProgramData/deployer/tmp"
)

// winSQL runs SQL on Windows' Postgres with the app's own login, from a file (cmd.exe can't carry it safely).
func (c dbConn) winSQL(ctx context.Context, timeout time.Duration, database, sql string) (string, error) {
	if err := os.MkdirAll(winTmp, 0o755); err != nil {
		return "", err
	}
	name := fmt.Sprintf("sql-%d.sql", time.Now().UnixNano())
	if err := os.WriteFile(filepath.Join(winTmp, name), []byte(sql+";\r\n"), 0o644); err != nil {
		return "", err
	}
	defer os.Remove(filepath.Join(winTmp, name))
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	on := c
	on.database = database
	cmd, err := c.pgCommand(cctx, "psql", append([]string{"-X", "-At", "--set=ON_ERROR_STOP=1", "--file=" + winTmpOnWin + "/" + name}, on.args()...)...)
	if err != nil {
		return "", err
	}
	return runCaptured(cmd, nil)
}

// runCaptured runs cmd; its output comes back (or goes to out when given), and on failure the error carries the
// last lines it wrote to stderr.
func runCaptured(cmd *exec.Cmd, out io.Writer) (string, error) {
	var stdout, stderr strings.Builder
	if out != nil {
		cmd.Stdout = out
	} else {
		cmd.Stdout = &stdout
	}
	cmd.Stderr = &stderr
	cmd.WaitDelay = 10 * time.Second
	if err := cmd.Run(); err != nil {
		if msg := lastLines(stderr.String(), 10); strings.TrimSpace(msg) != "" {
			return "", fmt.Errorf("%v: %s", err, msg)
		}
		return "", err
	}
	return stdout.String(), nil
}

// winProcessName is " (name.exe)" for a Windows process id, or "".
func winProcessName(ctx context.Context, pid int) string {
	out, err := winRun(ctx, winTasks, "/NH", "/FO", "CSV", "/FI", fmt.Sprintf("PID eq %d", pid))
	if err != nil {
		return ""
	}
	f := strings.Split(strings.TrimSpace(string(out)), ",")
	if len(f) < 2 || !strings.Contains(f[1], strconv.Itoa(pid)) {
		return ""
	}
	return " (" + strings.Trim(f[0], `"`) + ")"
}

// winPortHolders names the Windows processes listening on a port, seen from WSL (mirrored networking shares
// Windows' ports, which ss doesn't show).
func winPortHolders(ctx context.Context, port int) string {
	var who []string
	for pid, ps := range winListening(ctx) {
		for _, p := range ps {
			if p == port {
				who = append(who, fmt.Sprintf("Windows process %d%s", pid, winProcessName(ctx, pid)))
				break
			}
		}
	}
	sort.Strings(who)
	return strings.Join(who, "\n")
}

// winSocket is a Windows TCP socket on a port, in any state (netstat -ano).
type winSocket struct {
	Local, Remote, State string
	Pid                  int
}

// winPortSockets lists Windows' TCP sockets whose own address is on the port: listeners, and connections to it
// still open or closing (TIME_WAIT, owned by no process).
func winPortSockets(ctx context.Context, port int) ([]winSocket, error) {
	out, err := winRun(ctx, winNetstat, "-ano")
	if err != nil {
		return nil, err
	}
	var socks []winSocket
	suffix := ":" + strconv.Itoa(port)
	for _, line := range strings.Split(strings.ReplaceAll(string(out), "\r", ""), "\n") {
		f := strings.Fields(line)
		if len(f) != 5 || f[0] != "TCP" || !strings.HasSuffix(f[1], suffix) {
			continue
		}
		pid, err := strconv.Atoi(f[4])
		if err != nil {
			continue
		}
		socks = append(socks, winSocket{Local: f[1], Remote: f[2], State: f[3], Pid: pid})
	}
	return socks, nil
}

// freeWinPort makes a port Linux can bind inside WSL. With mirrored networking WSL refuses a port while Windows
// has any socket on it, even connections closing after their server stopped (TIME_WAIT lasts about two minutes),
// though Windows' own programs could bind it again. Processes holding the port are ended (taskkill /F); closing
// connections are waited out, up to wait.
func freeWinPort(ctx context.Context, port int, wait time.Duration, out io.Writer) error {
	deadline := time.Now().Add(wait)
	killed := map[int]bool{}
	lastNote := time.Time{}
	for {
		err := canBind(port)
		if err == nil {
			return nil
		}
		socks, serr := winPortSockets(ctx, port)
		if serr != nil {
			fmt.Fprintf(out, "! Couldn't list Windows' sockets on port %d: %v\n", port, serr)
		}
		closing := 0
		for _, s := range socks {
			// 0 is the idle process (TIME_WAIT), 4 is Windows itself (http.sys): neither can be ended.
			if s.Pid <= 4 {
				closing++
				continue
			}
			if killed[s.Pid] {
				continue
			}
			killed[s.Pid] = true
			fmt.Fprintf(out, "Windows process %d%s holds port %d (%s %s); ending it\n", s.Pid, winProcessName(ctx, s.Pid), port, s.State, s.Local)
			res, kerr := winRun(ctx, winTaskkill, "/PID", strconv.Itoa(s.Pid), "/T", "/F")
			fmt.Fprint(out, strings.ReplaceAll(string(res), "\r", ""))
			if kerr != nil {
				fmt.Fprintf(out, "! Couldn't end Windows process %d: %v\n", s.Pid, kerr)
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("port %d can't be taken over (%v).%s", port, err, portDiagnosis(port))
		}
		if time.Since(lastNote) > 20*time.Second {
			if closing > 0 {
				fmt.Fprintf(out, "Waiting for Windows to let go of port %d (%d connection(s) to it still closing)\n", port, closing)
			} else {
				fmt.Fprintf(out, "Waiting for port %d to be free (%v)\n", port, err)
			}
			lastNote = time.Now()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

// winExcludedRanges is the Windows reserved TCP port ranges (netsh's excludedportrange, IPv4 and IPv6) that hold
// the port, as "1000-1099 (ipv4)", or "". Nothing on Windows listens on a reserved port, but nothing may bind it.
func winExcludedRanges(ctx context.Context, port int) string {
	var hits []string
	for _, v := range []string{"ipv4", "ipv6"} {
		out, err := winRun(ctx, winNetsh, "interface", v, "show", "excludedportrange", "protocol=tcp")
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(out), "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			lo, err1 := strconv.Atoi(f[0])
			hi, err2 := strconv.Atoi(f[1])
			if err1 == nil && err2 == nil && lo <= port && port <= hi {
				hits = append(hits, fmt.Sprintf("%d-%d (%s)", lo, hi, v))
			}
		}
	}
	return strings.Join(hits, ", ")
}

//go:build linux

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

// Report seeds (from 0.22.0): the report builder's seeded reports live in each client's database, and the backend's
// seeder only runs on a client's first deploy. A release that adds or changes seeded reports needs
// `node server/rb/seeds/sync.js` run in the client's backend. reportSeeds either checks (read only: what that sync
// would create or update) or applies it, inside the client's live backend container, with the container's own
// settings, so it reaches the client's database the way the backend does.

type reportSeedsSpec struct {
	Code      string `json:"code"`
	Component string `json:"component"`
	Apply     bool   `json:"apply"`
}

const (
	seedsScript = "server/rb/seeds/sync.js"
	seedsMarker = "VEC_REPORT_SEEDS "
)

// seedsCheckJS answers one line: VEC_REPORT_SEEDS {"reports":[{key,name,status,error?}]}, or {"unsupported":true} for a
// backend without report seeds. It uses the backend's own checkSeeds when it has one; backends before that get the
// same comparison here (sync.js's: a report's content without its arrangement fields, against the seed's). Only reads.
const seedsCheckJS = `
const path = require('path'), fs = require('fs');
const say = (o) => { process.stdout.write('\n' + '` + seedsMarker + `' + JSON.stringify(o) + '\n'); process.exit(0); };
(async () => {
  if (!fs.existsSync('` + seedsScript + `')) return say({ unsupported: true });
  const r = (p) => require(path.resolve(p));
  const sync = r('` + seedsScript + `');
  if (typeof sync.checkSeeds === 'function') return say({ reports: await sync.checkSeeds() });
  const db = r('server/models'), svc = r('server/rb/reportService');
  const { loadSeedTemplates } = r('server/rb/seeds/index.js'), { normalizeTemplate } = r('server/rb/engine/validate');
  const ARRANGEMENT = ['visibility', 'permissions', 'category', 'order', 'tags'];
  const content = (t) => { const c = JSON.parse(JSON.stringify(t)); for (const k of ARRANGEMENT) delete c[k]; return svc.checksumOf(c); };
  const reports = [];
  for (const tpl of loadSeedTemplates()) {
    try {
      const ex = await db.RbReport.findOne({ where: { key: tpl.key } });
      const seed = content(normalizeTemplate(tpl));
      let status;
      if (!ex) status = 'missing';
      else if (!ex.isSeeded) status = 'user-owned';
      else {
        const stored = ex.metadata && ex.metadata.seedContentChecksum, cur = content(ex.template);
        status = cur === seed ? 'current' : stored && stored !== cur ? 'edited' : 'outdated';
      }
      reports.push({ key: tpl.key, name: tpl.name, status });
    } catch (e) { reports.push({ key: tpl.key, name: tpl.name, status: 'error', error: e.message }); }
  }
  say({ reports });
})().catch((e) => say({ error: String((e && e.message) || e) }));
`

func seedsContainer(ctx context.Context, s reportSeedsSpec) (string, error) {
	if !reCode.MatchString(s.Code) || !reCode.MatchString(s.Component) {
		return "", errors.New("bad deployment or component")
	}
	c := liveUpstreams(ctx)[routeID(s.Code, s.Component)]
	if c == "" {
		return "", errors.New("no live container for this component; deploy it first")
	}
	return c, nil
}

// checkReportSeeds answers {"result": <the script's JSON>}. Reads only, so it doesn't take the task slot.
func checkReportSeeds(ctx context.Context, s reportSeedsSpec) (map[string]string, error) {
	c, err := seedsContainer(ctx, s)
	if err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, "docker", "exec", c, "node", "-e", seedsCheckJS)
	cmd.WaitDelay = 10 * time.Second
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	runErr := cmd.Run()
	for _, line := range strings.Split(buf.String(), "\n") {
		if strings.HasPrefix(line, seedsMarker) {
			return map[string]string{"result": strings.TrimSpace(strings.TrimPrefix(line, seedsMarker))}, nil
		}
	}
	tail := strings.TrimSpace(buf.String())
	if len(tail) > 1500 {
		tail = "…" + tail[len(tail)-1500:]
	}
	if runErr != nil {
		return nil, fmt.Errorf("checking the reports in %s failed (%v): %s", c, runErr, tail)
	}
	return nil, fmt.Errorf("checking the reports in %s gave no answer: %s", c, tail)
}

// syncReportSeeds runs the backend's own sync, which creates missing seeded reports and updates ones nobody edited.
func syncReportSeeds(ctx context.Context, s reportSeedsSpec, out io.Writer) error {
	c, err := seedsContainer(ctx, s)
	if err != nil {
		return err
	}
	if err := docker(ctx, io.Discard, "exec", c, "test", "-f", seedsScript); err != nil {
		return fmt.Errorf("%s has no %s: this backend version has no seeded reports", c, seedsScript)
	}
	fmt.Fprintf(out, "==> node %s (in %s)\n", seedsScript, c)
	sctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := docker(sctx, out, "exec", c, "node", seedsScript); err != nil {
		return fmt.Errorf("the sync failed (%w); reports listed as error above weren't synced", err)
	}
	fmt.Fprintln(out, "\nDone: the seeded reports are synced.")
	return nil
}

//go:build linux

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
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
	// Force (from 0.25.0, with Apply): seeded reports to overwrite with the seed even though they were edited in the
	// builder.
	Force []string `json:"force,omitempty"`
}

const (
	seedsScript = "server/rb/seeds/sync.js"
	seedsMarker = "VEC_REPORT_SEEDS "
)

// seedsLibJS loads what the check and the override share: the backend's models and report service, the seed
// templates, and contentOf (a template without its arrangement fields, as sync.js compares them).
const seedsLibJS = `
const path = require('path'), fs = require('fs');
const say = (o) => { process.stdout.write('\n' + '` + seedsMarker + `' + JSON.stringify(o) + '\n'); process.exit(0); };
const r = (p) => require(path.resolve(p));
const lib = () => {
  const db = r('server/models'), svc = r('server/rb/reportService');
  const { loadSeedTemplates } = r('server/rb/seeds/index.js'), { normalizeTemplate } = r('server/rb/engine/validate');
  const ARRANGEMENT = ['visibility', 'permissions', 'category', 'order', 'tags'];
  const contentOf = (t) => { const c = JSON.parse(JSON.stringify(t || {})); for (const k of ARRANGEMENT) delete c[k]; return c; };
  return { db, svc, seeds: loadSeedTemplates(), normalizeTemplate, ARRANGEMENT, contentOf, checksum: (t) => svc.checksumOf(contentOf(t)) };
};
`

// seedsCheckJS answers one line: VEC_REPORT_SEEDS {"reports":[{key,name,status,error?,changes?}]}, or {"unsupported":true}
// for a backend without report seeds. It uses the backend's own checkSeeds when it has one; backends before that get
// the same comparison here (sync.js's: a report's content without its arrangement fields, against the seed's). Only
// reads. From 0.25.0, each report edited or taken over in the builder also says what differs from the seed (changes:
// [{path, seed, current}], null for a side that hasn't it), who last saved it and when, and whether the seed itself
// moved on since the report was last seeded.
const seedsCheckJS = seedsLibJS + `
const SHOW = 20000, MAX = 80;
const show = (v) => { if (v === undefined) return null; const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2); return s.length > SHOW ? s.slice(0, SHOW) + '\n…' : s; };
const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);
// Arrays of objects with a unique key, name or id are matched by it, so one added column isn't every column changed.
const keyOf = (a) => ['key', 'name', 'id'].find((f) => a.length && a.every((x) => obj(x) && typeof x[f] === 'string') && new Set(a.map((x) => x[f])).size === a.length);
function diff(a, b, p, out) {
  if (out.length >= MAX || JSON.stringify(a) === JSON.stringify(b)) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    const f = keyOf(a);
    if (f && keyOf(b) === f) {
      const ma = new Map(a.map((x) => [x[f], x])), mb = new Map(b.map((x) => [x[f], x]));
      for (const k of new Set([...ma.keys(), ...mb.keys()])) diff(ma.get(k), mb.get(k), p + '[' + k + ']', out);
      const oa = a.map((x) => x[f]).filter((k) => mb.has(k)), ob = b.map((x) => x[f]).filter((k) => ma.has(k));
      if (oa.join('\0') !== ob.join('\0')) out.push({ path: p + ' (order)', seed: oa.join(', '), current: ob.join(', ') });
      return;
    }
    if (a.length === b.length) { a.forEach((x, i) => diff(x, b[i], p + '[' + i + ']', out)); return; }
  } else if (obj(a) && obj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], p ? p + '.' + k : k, out);
    return;
  }
  out.push({ path: p || '(the whole report)', seed: show(a), current: show(b) });
}
(async () => {
  if (!fs.existsSync('` + seedsScript + `')) return say({ unsupported: true });
  const sync = r('` + seedsScript + `');
  const L = lib();
  let reports;
  if (typeof sync.checkSeeds === 'function') reports = await sync.checkSeeds();
  else {
    reports = [];
    for (const tpl of L.seeds) {
      try {
        const ex = await L.db.RbReport.findOne({ where: { key: tpl.key } });
        const seed = L.checksum(L.normalizeTemplate(tpl));
        let status;
        if (!ex) status = 'missing';
        else if (!ex.isSeeded) status = 'user-owned';
        else {
          const stored = ex.metadata && ex.metadata.seedContentChecksum, cur = L.checksum(ex.template);
          status = cur === seed ? 'current' : stored && stored !== cur ? 'edited' : 'outdated';
        }
        reports.push({ key: tpl.key, name: tpl.name, status });
      } catch (e) { reports.push({ key: tpl.key, name: tpl.name, status: 'error', error: e.message }); }
    }
  }
  for (const x of reports) {
    if (x.status !== 'edited' && x.status !== 'user-owned') continue;
    try {
      const tpl = L.seeds.find((t) => t.key === x.key), ex = await L.db.RbReport.findOne({ where: { key: x.key } });
      const seed = L.normalizeTemplate(tpl), changes = [];
      diff(L.contentOf(seed), L.contentOf(ex.template), '', changes);
      x.changes = changes;
      const stored = ex.metadata && ex.metadata.seedContentChecksum;
      x.seedChanged = !!stored && stored !== L.checksum(seed);
      x.editedAt = ex.updatedAt;
      x.version = ex.version;
      if (ex.updatedBy) {
        const u = await L.db.User.findByPk(ex.updatedBy).catch(() => null);
        if (u) x.editedBy = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || null;
      }
    } catch (e) { x.diffError = e.message; }
  }
  say({ reports });
})().catch((e) => say({ error: String((e && e.message) || e) }));
`

// seedsForceJS (from 0.25.0) overwrites the reports named in VEC_FORCE (comma separated keys) with this backend's
// seed, the way sync.js updates an unedited one: the seed's content, the report's own arrangement (category, order,
// visibility, permissions, tags). Only seeded reports; one taken over in the builder is left. The edited version
// stays in the report's history in the builder.
const seedsForceJS = seedsLibJS + `
(async () => {
  const L = lib(), keys = (process.env.VEC_FORCE || '').split(',').filter(Boolean);
  let failed = 0;
  for (const key of keys) {
    try {
      const tpl = L.seeds.find((t) => t.key === key), ex = await L.db.RbReport.findOne({ where: { key } });
      if (!tpl) { failed++; console.log('not seeded   ' + key + ' - this backend has no seeded report with this key'); continue; }
      if (!ex) { console.log('missing      ' + key + ' - the sync adds it'); continue; }
      if (!ex.isSeeded) { failed++; console.log('left         ' + key + " - it was taken over in the builder, so it's not overwritten"); continue; }
      const next = JSON.parse(JSON.stringify(tpl));
      for (const k of L.ARRANGEMENT) if (ex.template && ex.template[k] !== undefined) next[k] = ex.template[k];
      const saved = await L.svc.saveTemplate({ id: ex.id, template: next, label: 'Seed override', isSeeded: true });
      await L.db.RbReport.update({ metadata: { ...(ex.metadata || {}), seedContentChecksum: L.checksum(L.normalizeTemplate(tpl)) } }, { where: { id: saved.id }, hooks: false, silent: true });
      console.log('overwritten  ' + key + ' - the edited version stays in its history as v' + ex.version);
    } catch (e) { failed++; console.log('error        ' + key + ' - ' + e.message); }
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
`

var reSeedKey = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$`)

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

// syncReportSeeds overwrites the reports in s.Force with their seeds (if any), then runs the backend's own sync, which
// creates missing seeded reports and updates ones nobody edited, and ends with the reports the sync left as they are.
func syncReportSeeds(ctx context.Context, s reportSeedsSpec, out io.Writer) error {
	c, err := seedsContainer(ctx, s)
	if err != nil {
		return err
	}
	for _, k := range s.Force {
		if !reSeedKey.MatchString(k) {
			return fmt.Errorf("bad report key %q", k)
		}
	}
	if err := docker(ctx, io.Discard, "exec", c, "test", "-f", seedsScript); err != nil {
		return fmt.Errorf("%s has no %s: this backend version has no seeded reports", c, seedsScript)
	}
	sctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if len(s.Force) > 0 {
		fmt.Fprintf(out, "==> Overwriting %d edited report(s) with this backend's seed (in %s)\n", len(s.Force), c)
		if err := docker(sctx, out, "exec", "-e", "VEC_FORCE="+strings.Join(s.Force, ","), c, "node", "-e", seedsForceJS); err != nil {
			return fmt.Errorf("overwriting the edited reports failed (%w); see above", err)
		}
		fmt.Fprintln(out)
	}
	fmt.Fprintf(out, "==> node %s (in %s)\n", seedsScript, c)
	var buf bytes.Buffer
	if err := docker(sctx, io.MultiWriter(out, &buf), "exec", c, "node", seedsScript); err != nil {
		return fmt.Errorf("the sync failed (%w); reports listed as error above weren't synced", err)
	}
	var edited, owned []string
	for _, line := range strings.Split(buf.String(), "\n") {
		f := strings.Fields(line)
		switch {
		case len(f) == 0:
		case strings.HasPrefix(line, "skipped (edited"):
			edited = append(edited, f[len(f)-1])
		case strings.HasPrefix(line, "skipped (user-owned)"):
			owned = append(owned, f[len(f)-1])
		}
	}
	fmt.Fprintln(out, "\nDone: the seeded reports are synced.")
	if len(edited) > 0 {
		fmt.Fprintf(out, "Left as they are, because they were edited in the builder (%d): %s\n", len(edited), strings.Join(edited, ", "))
		fmt.Fprintln(out, "The Reports card on the client's page shows what changed in each, and can overwrite them with the seed.")
	}
	if len(owned) > 0 {
		fmt.Fprintf(out, "Left as they are, because they were taken over in the builder (%d): %s\n", len(owned), strings.Join(owned, ", "))
	}
	return nil
}

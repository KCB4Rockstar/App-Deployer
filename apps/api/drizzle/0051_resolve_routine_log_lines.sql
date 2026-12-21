-- Routine log lines (Caddy's JSON info/warn lines, Node's process warnings, "WARN" lines) were collected as errors
-- before the parser read their level. They're marked resolved, not deleted; they're no longer collected.
INSERT INTO "error_marks" ("fingerprint", "state", "note", "by", "at")
SELECT DISTINCT "fingerprint", 'resolved', 'Routine log lines (info and warnings), not errors: no longer collected', 'App Deployer', now()
FROM "backend_events"
WHERE "kind" = 'error'
  AND ("title" ~ '^\{"level":"(trace|debug|info|notice|warn|warning)"'
    OR "title" ~ '^\(node:\d+\) (\[\w+\] )?\w*Warning:'
    OR "title" ~ '^([0-9:./TZ+-]+\s+){0,2}\[?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING)\]?(\s|:)')
ON CONFLICT ("fingerprint") DO NOTHING;

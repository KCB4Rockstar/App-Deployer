//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// readPostgres (agents from 0.40.0): a read-only look at the machine's own Postgres, for the server page's Postgres
// card and the Errors page's slow queries. It runs as the postgres user over the local socket, so it sees every
// database and every query's text, and nothing leaves the machine but these figures and the slow queries' text.
type readPostgresSpec struct {
	Port int `json:"port"`
	// Queries running longer than this many milliseconds are listed.
	SlowMs int `json:"slowMs"`
}

// The answer is one JSON object, built by Postgres itself. Client connections only: Postgres's own processes have
// slots of their own. Of max_connections, the reserved ones are kept for superusers, so `usable` is what apps can have.
const postgresInfoSQL = `select json_build_object(
  'version', current_setting('server_version'),
  'maxConnections', current_setting('max_connections')::int,
  'usable', current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
            - coalesce(nullif(current_setting('reserved_connections', true), '')::int, 0),
  'used', (select count(*) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()),
  'active', (select count(*) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()
             and state is distinct from 'idle'),
  'databases', coalesce((select json_agg(json_build_object(
      'name', d.datname,
      'owner', pg_get_userbyid(d.datdba),
      'sizeBytes', pg_database_size(d.datname),
      'connections', (select count(*) from pg_stat_activity a where a.datname = d.datname
                      and a.backend_type = 'client backend' and a.pid <> pg_backend_pid())) order by d.datname)
    from pg_database d where not d.datistemplate and d.datallowconn and d.datname <> 'postgres'), '[]'::json),
  'running', coalesce((select json_agg(json_build_object(
      'pid', pid, 'database', datname, 'startedAt', query_start,
      'ms', (extract(epoch from now() - query_start) * 1000)::bigint,
      'query', left(query, 4000), 'wait', wait_event_type))
    from pg_stat_activity
    where state = 'active' and backend_type = 'client backend' and pid <> pg_backend_pid()
      and datname is not null and datname <> 'postgres'
      and query_start < now() - make_interval(secs => (%d / 1000.0)::float8)), '[]'::json),
  'statements', exists(select 1 from pg_extension where extname = 'pg_stat_statements'))`

// pg_stat_statements' totals since it was last reset; the control plane compares two looks to find slow statements.
const postgresStatementsSQL = `select coalesce(json_agg(json_build_object(
    'id', s.queryid::text || ':' || s.dbid, 'database', d.datname, 'calls', s.calls,
    'totalMs', s.total_exec_time, 'query', left(s.query, 4000))), '[]'::json)
  from pg_stat_statements s join pg_database d on d.oid = s.dbid
  where d.datname <> 'postgres' and s.queryid is not null`

func readPostgres(ctx context.Context, s readPostgresSpec) (map[string]string, error) {
	if s.Port < 1 || s.Port > 65535 {
		return nil, errors.New("bad port")
	}
	if s.SlowMs < 100 || s.SlowMs > 3_600_000 {
		return nil, errors.New("bad slowMs")
	}
	if _, err := pgTool("psql"); err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	info, err := pgAdmin(cctx, s.Port, "postgres", fmt.Sprintf(postgresInfoSQL, s.SlowMs))
	if err != nil {
		return nil, err
	}
	data := map[string]string{"postgres": info}
	var has struct {
		Statements bool `json:"statements"`
	}
	if json.Unmarshal([]byte(info), &has) == nil && has.Statements {
		if st, err := pgAdmin(cctx, s.Port, "postgres", postgresStatementsSQL); err == nil {
			data["statements"] = st
		} else {
			data["statementsError"] = err.Error()
		}
	}
	return data, nil
}

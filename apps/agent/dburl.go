package main

import (
	"net/url"
	"strings"
)

// withDatabaseURL gives a deployment's settings the DB2_* values the local backups and restores read, taken from its
// DATABASE_URL when it has no DB2_* of its own: an app deployment's containers get only DATABASE_URL (VEC's got
// DB2_*). Settings that already name DB2_DATABASE, or have no usable postgres:// URL, come back as they were.
func withDatabaseURL(env map[string]string) map[string]string {
	if env == nil || env["DB2_DATABASE"] != "" || env["DATABASE_URL"] == "" {
		return env
	}
	u, err := url.Parse(env["DATABASE_URL"])
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil {
		return env
	}
	database := strings.TrimPrefix(u.Path, "/")
	if database == "" || strings.Contains(database, "/") {
		return env
	}
	out := make(map[string]string, len(env)+6)
	for k, v := range env {
		out[k] = v
	}
	pw, _ := u.User.Password()
	out["DB2_HOST"] = u.Hostname()
	out["DB2_PORT"] = u.Port()
	out["DB2_DATABASE"] = database
	out["DB2_USERNAME"] = u.User.Username()
	out["DB2_PASSWORD"] = pw
	switch u.Query().Get("sslmode") {
	case "require", "verify-ca", "verify-full":
		out["DB2_SSL"] = "true"
	default:
		out["DB2_SSL"] = "false"
	}
	return out
}

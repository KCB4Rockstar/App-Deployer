package main

import "testing"

func TestWithDatabaseURL(t *testing.T) {
	got := withDatabaseURL(map[string]string{"DATABASE_URL": "postgres://ttrl_ttrl:p%40ss%2Fw@127.0.0.1:5432/ttrl_ttrl", "PORT": "3200"})
	want := map[string]string{"DB2_HOST": "127.0.0.1", "DB2_PORT": "5432", "DB2_DATABASE": "ttrl_ttrl", "DB2_USERNAME": "ttrl_ttrl", "DB2_PASSWORD": "p@ss/w", "DB2_SSL": "false", "PORT": "3200"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
	if s := withDatabaseURL(map[string]string{"DATABASE_URL": "postgres://u:p@db.example:25060/x?sslmode=require"})["DB2_SSL"]; s != "true" {
		t.Errorf("sslmode=require gave DB2_SSL %q", s)
	}
	// DB2_* of its own wins; anything that isn't a postgres URL with a database is left alone.
	for _, env := range []map[string]string{
		{"DB2_DATABASE": "vec", "DATABASE_URL": "postgres://u:p@h/other"},
		{"DATABASE_URL": "mysql://u:p@h/db"},
		{"DATABASE_URL": "postgres://u:p@h/"},
		{"DATABASE_URL": "postgres://h/db"},
		{"DATABASE_URL": "::not a url"},
		{"PORT": "1"},
	} {
		if got := withDatabaseURL(env); got["DB2_DATABASE"] != env["DB2_DATABASE"] || got["DB2_HOST"] != "" {
			t.Errorf("%v became %v", env, got)
		}
	}
	if withDatabaseURL(nil) != nil {
		t.Error("nil should stay nil")
	}
}

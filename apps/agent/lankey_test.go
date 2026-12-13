//go:build linux

package main

import "testing"

func TestLanAccessKey(t *testing.T) {
	ok := lanAccessSpec{Code: "guesthouse", Key: "guesthouse.lpr", Action: "disable"}
	if err := ok.validate(); err != nil || ok.stateKey() != "guesthouse.lpr" {
		t.Fatalf("app key refused: %v", err)
	}
	if k := (lanAccessSpec{Code: "guesthouse"}).stateKey(); k != "guesthouse" {
		t.Fatalf("VEC key %q", k)
	}
	for _, bad := range []string{"other.lpr", "guesthouse", "guesthouse.lpr/../x", "guesthouse.LPR"} {
		s := lanAccessSpec{Code: "guesthouse", Key: bad, Action: "disable"}
		if s.validate() == nil {
			t.Errorf("key %q accepted", bad)
		}
	}
	if lanPortAllowed(3250) {
		t.Error("internal port allowed")
	}
}

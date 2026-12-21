package main

import (
	"errors"
	"testing"
	"time"
)

type tOutput struct{ ID, Chunk string }
type tResult struct{ ID string }
type tInventory struct{}

func (tOutput) waitsForConnection() {}
func (tResult) waitsForConnection() {}
func (r tResult) resultID() string  { return r.ID }

func resetSendState() {
	liveSend.Store(nil)
	unsent, recent = nil, nil
	timeNow = time.Now
}

func TestOutputAndResultsWaitForTheNextConnection(t *testing.T) {
	resetSendState()
	sendLive(tOutput{"a", "Healthy\n"})
	sendTaskResult(tResult{"a"})
	sendLive(tInventory{}) // not kept: a new one is sent anyway

	var got []any
	resendAfterConnect(func(v any) error { got = append(got, v); return nil })
	if len(got) != 2 {
		t.Fatalf("sent %d messages, want the output and the result once each: %#v", len(got), got)
	}
	if _, ok := got[0].(tOutput); !ok {
		t.Errorf("first should be the output, got %#v", got[0])
	}
	if r, ok := got[1].(tResult); !ok || r.ID != "a" {
		t.Errorf("second should be the result, got %#v", got[1])
	}
}

func TestRecentResultsAreSentAgainAfterAReconnect(t *testing.T) {
	resetSendState()
	ok := func(any) error { return nil }
	liveSend.Store(&ok)
	// Written to a connection that was already dying: no error, but never arrived.
	sendTaskResult(tResult{"b"})
	liveSend.Store(nil)

	var ids []string
	resendAfterConnect(func(v any) error { ids = append(ids, v.(tResult).ID); return nil })
	if len(ids) != 1 || ids[0] != "b" {
		t.Fatalf("resent %v, want [b]", ids)
	}
}

func TestOldResultsAreNotSentAgain(t *testing.T) {
	resetSendState()
	start := time.Now()
	timeNow = func() time.Time { return start }
	sendTaskResult(tResult{"old"})
	timeNow = func() time.Time { return start.Add(11 * time.Minute) }
	unsent = nil
	n := 0
	resendAfterConnect(func(any) error { n++; return nil })
	if n != 0 {
		t.Fatalf("resent %d, want none after %s", n, resendFor)
	}
}

func TestAFailedResendKeepsTheRestForLater(t *testing.T) {
	resetSendState()
	sendLive(tOutput{"c", "1"})
	sendLive(tOutput{"c", "2"})
	calls := 0
	resendAfterConnect(func(any) error {
		calls++
		if calls == 2 {
			return errors.New("dropped")
		}
		return nil
	})
	if len(unsent) != 1 || unsent[0].(tOutput).Chunk != "2" {
		t.Fatalf("unsent = %#v, want chunk 2 kept", unsent)
	}
}

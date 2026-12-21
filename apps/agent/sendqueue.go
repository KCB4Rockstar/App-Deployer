package main

import (
	"sync"
	"sync/atomic"
	"time"
)

// liveSend points at the current connection's send function, or nil while disconnected.
var liveSend atomic.Pointer[func(any) error]

// What couldn't be sent (no connection, or the write failed) waits for the next connection, and the results of recent
// tasks are sent again on every new connection: a result written just as the connection died can be lost without an
// error, and the control plane would then wait for it until its timeout. It ignores a result it already has.
var (
	unsentMu  sync.Mutex
	unsent    []any
	recent    []sentResult
	maxUnsent = 500
	resendFor = 10 * time.Minute
	timeNow   = time.Now
)

type sentResult struct {
	at  time.Time
	msg taskResult
}

// waitsForConnection marks a message kept until it can be sent (a task's output and result; protocol.go's types).
type waitsForConnection interface{ waitsForConnection() }

// taskResult is a long-running task's result.
type taskResult interface {
	waitsForConnection
	resultID() string
}

func sendLive(v any) {
	if f := liveSend.Load(); f != nil && (*f)(v) == nil {
		return
	}
	// Only a task's output and results wait; an inventory or a read is asked for again.
	if _, ok := v.(waitsForConnection); ok {
		unsentMu.Lock()
		if len(unsent) < maxUnsent {
			unsent = append(unsent, v)
		}
		unsentMu.Unlock()
	}
}

// sendTaskResult sends a long-running task's result and remembers it, to be sent again after a reconnect.
func sendTaskResult(r taskResult) {
	unsentMu.Lock()
	recent = append(recentSince(timeNow().Add(-resendFor)), sentResult{timeNow(), r})
	unsentMu.Unlock()
	sendLive(r)
}

// recentSince drops results older than t. Callers hold unsentMu.
func recentSince(t time.Time) []sentResult {
	keep := recent[:0]
	for _, r := range recent {
		if r.at.After(t) {
			keep = append(keep, r)
		}
	}
	return keep
}

// resendAfterConnect sends what waited for a connection, then the recent results again (skipping ones just sent).
func resendAfterConnect(send func(any) error) {
	unsentMu.Lock()
	queue := unsent
	unsent = nil
	recent = recentSince(timeNow().Add(-resendFor))
	results := append([]sentResult(nil), recent...)
	unsentMu.Unlock()
	done := map[string]bool{}
	for i, v := range queue {
		if err := send(v); err != nil {
			unsentMu.Lock()
			unsent = append(queue[i:], unsent...)
			unsentMu.Unlock()
			return
		}
		if r, ok := v.(taskResult); ok {
			done[r.resultID()] = true
		}
	}
	for _, r := range results {
		if !done[r.msg.resultID()] {
			if send(r.msg) != nil {
				return
			}
		}
	}
}

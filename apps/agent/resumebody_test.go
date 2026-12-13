package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// cutWriter aborts the connection after limit bytes of body.
type cutWriter struct {
	http.ResponseWriter
	left int
}

func (w *cutWriter) Write(p []byte) (int, error) {
	if len(p) > w.left {
		n, _ := w.ResponseWriter.Write(p[:w.left])
		w.ResponseWriter.(http.Flusher).Flush()
		w.left = 0
		_ = n
		panic(http.ErrAbortHandler)
	}
	w.left -= len(p)
	return w.ResponseWriter.Write(p)
}

// cuttingServer serves data with an ETag and Range support, cutting each of the first cuts responses after every
// bytes. etag returns the ETag to send on a request.
func cuttingServer(t *testing.T, data []byte, cuts int, every int, etag func(n int) string) (*httptest.Server, *atomic.Int32) {
	var reqs atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := int(reqs.Add(1))
		w.Header().Set("ETag", etag(n))
		var rw http.ResponseWriter = w
		if n <= cuts {
			rw = &cutWriter{ResponseWriter: w, left: every}
		}
		http.ServeContent(rw, r, "backup.dump", time.Time{}, bytes.NewReader(data))
	}))
	t.Cleanup(srv.Close)
	return srv, &reqs
}

func testData() []byte {
	data := make([]byte, 3<<20)
	rand.New(rand.NewSource(1)).Read(data)
	copy(data, "PGDMP")
	return data
}

func TestResumingBodyContinuesAfterCuts(t *testing.T) {
	data := testData()
	srv, reqs := cuttingServer(t, data, 3, 700<<10, func(int) string { return `"v1"` })
	var log strings.Builder
	r := newResumingBody(context.Background(), srv.URL, &log)
	r.retry = time.Millisecond
	if err := r.open(); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v\n%s", err, log.String())
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("got %d bytes, want the %d sent, unchanged", len(got), len(data))
	}
	if reqs.Load() != 4 || strings.Count(log.String(), "download interrupted") != 3 {
		t.Fatalf("%d requests, log:\n%s", reqs.Load(), log.String())
	}
}

func TestResumingBodyStopsWhenTheBackupChanges(t *testing.T) {
	data := testData()
	srv, _ := cuttingServer(t, data, 1, 700<<10, func(n int) string {
		if n == 1 {
			return `"v1"`
		}
		return `"v2"`
	})
	r := newResumingBody(context.Background(), srv.URL, io.Discard)
	r.retry = time.Millisecond
	if err := r.open(); err != nil {
		t.Fatal(err)
	}
	_, err := io.ReadAll(r)
	if !errors.Is(err, errBackupChanged) || !errors.Is(r.err, errBackupChanged) {
		t.Fatalf("err = %v, r.err = %v; want the backup changed", err, r.err)
	}
}

func TestResumingBodyGivesUp(t *testing.T) {
	data := testData()
	// Every response is cut before any data: nothing ever arrives after the first cut.
	srv, reqs := cuttingServer(t, data, 1000, 0, func(int) string { return `"v1"` })
	r := newResumingBody(context.Background(), srv.URL, io.Discard)
	r.retry = time.Millisecond
	if err := r.open(); err != nil {
		t.Fatal(err)
	}
	_, err := io.ReadAll(r)
	if err == nil || r.err == nil || !strings.Contains(r.err.Error(), "gave up after") {
		t.Fatalf("err = %v, r.err = %v", err, r.err)
	}
	if int(reqs.Load()) != downloadTries {
		t.Fatalf("%d requests, want %d", reqs.Load(), downloadTries)
	}
}

func TestResumingBodyResumesAStallButNotASlowReader(t *testing.T) {
	data := testData()
	var reqs atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		if reqs.Add(1) == 1 {
			// Send part of it, then go quiet without closing.
			w.Header().Set("Content-Length", "3145728")
			w.Write(data[:1<<20])
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		}
		http.ServeContent(w, r, "backup.dump", time.Time{}, bytes.NewReader(data))
	}))
	t.Cleanup(srv.Close)
	var log strings.Builder
	r := newResumingBody(context.Background(), srv.URL, &log)
	r.retry, r.stall = time.Millisecond, 300*time.Millisecond
	if err := r.open(); err != nil {
		t.Fatal(err)
	}
	// A consumer that pauses longer than the stall time between reads.
	var got []byte
	buf := make([]byte, 256<<10)
	for {
		n, err := r.Read(buf)
		got = append(got, buf[:n]...)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read: %v\n%s", err, log.String())
		}
		if len(got) < 1<<20 {
			time.Sleep(500 * time.Millisecond)
		}
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("got %d bytes, want the %d sent, unchanged", len(got), len(data))
	}
	if reqs.Load() != 2 || !strings.Contains(log.String(), errDownloadStalled.Error()) {
		t.Fatalf("%d requests, log:\n%s", reqs.Load(), log.String())
	}
}

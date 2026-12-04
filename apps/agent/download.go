package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
	"time"
)

const (
	// A machine at a client's site can be on a very slow link (a few KB/s), where an 8 MB agent takes a quarter of an
	// hour. So a download only gives up when nothing arrives for downloadStall, or after downloadMax in all.
	downloadStall = 2 * time.Minute
	downloadMax   = 2 * time.Hour
)

var errDownloadStalled = errors.New("the download stopped: nothing arrived for 2 minutes")

// download copies url's body (at most limit bytes) to w, logging progress to out every 30 seconds.
func download(ctx context.Context, url string, w io.Writer, limit int64, out io.Writer) (int64, error) {
	ctx, cancelMax := context.WithTimeout(ctx, downloadMax)
	defer cancelMax()
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("download failed: %s", res.Status)
	}

	var got atomic.Int64
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{})
	defer close(done)
	start := time.Now()
	go func() {
		check := time.NewTicker(5 * time.Second)
		defer check.Stop()
		lastReport := time.Now()
		for {
			select {
			case <-done:
				return
			case now := <-check.C:
				if now.Sub(time.Unix(0, last.Load())) > downloadStall {
					cancel(errDownloadStalled)
					return
				}
				if now.Sub(lastReport) >= 30*time.Second {
					lastReport = now
					n := got.Load()
					rate := float64(n) / now.Sub(start).Seconds()
					if res.ContentLength > 0 {
						fmt.Fprintf(out, "  %s of %s (%s/s)\n", humanBytes(n), humanBytes(res.ContentLength), humanBytes(int64(rate)))
					} else {
						fmt.Fprintf(out, "  %s (%s/s)\n", humanBytes(n), humanBytes(int64(rate)))
					}
				}
			}
		}
	}()

	n, err := io.Copy(w, &progressReader{r: io.LimitReader(res.Body, limit), got: &got, last: &last})
	if err != nil {
		if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
			return n, cause
		}
		return n, err
	}
	if res.ContentLength > 0 && n != res.ContentLength {
		return n, fmt.Errorf("download ended early: got %s of %s", humanBytes(n), humanBytes(res.ContentLength))
	}
	return n, nil
}

type progressReader struct {
	r    io.Reader
	got  *atomic.Int64
	last *atomic.Int64
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.got.Add(int64(n))
		p.last.Store(time.Now().UnixNano())
	}
	return n, err
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.0f KB", float64(n)/(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

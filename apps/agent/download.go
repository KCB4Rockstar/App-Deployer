package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"sync/atomic"
	"time"
)

const (
	// A machine at a client's site can be on a very slow link (a few KB/s), where an 8 MB agent takes a quarter of an
	// hour and a long connection may be cut on the way. So a download only gives up when nothing arrives for
	// downloadStall, continues where it stopped after a cut (up to downloadTries times), and stops after downloadMax.
	downloadStall = 2 * time.Minute
	downloadMax   = 2 * time.Hour
	downloadTries = 20
)

var (
	errDownloadStalled = errors.New("nothing arrived for 2 minutes")
	errNoResume        = errors.New("the server can't continue a partial download")
	reContentRange     = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)
)

// download copies url's body (at most limit bytes) to w, logging progress to out every 30 seconds. After a cut it
// asks for the rest (an HTTP Range request) and keeps writing to w where it left off.
func download(ctx context.Context, url string, w io.Writer, limit int64, out io.Writer) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, downloadMax)
	defer cancel()
	start := time.Now()
	var got, total int64 = 0, -1
	var err error
	for try := 1; try <= downloadTries; try++ {
		var n int64
		n, total, err = downloadFrom(ctx, url, w, got, total, limit, start, out)
		got += n
		if err == nil {
			return got, nil
		}
		if ctx.Err() != nil || errors.Is(err, errNoResume) || got >= limit {
			return got, err
		}
		fmt.Fprintf(out, "  interrupted at %s (%v); continuing in 10 seconds (try %d of %d)\n", humanBytes(got), err, try, downloadTries)
		select {
		case <-ctx.Done():
			return got, ctx.Err()
		case <-time.After(10 * time.Second):
		}
	}
	return got, fmt.Errorf("gave up after %d tries: %w", downloadTries, err)
}

// downloadFrom fetches url from byte offset (the whole thing when 0) and writes it to w. It returns how many bytes it
// wrote and the full size, when the server said.
func downloadFrom(ctx context.Context, url string, w io.Writer, offset, total, limit int64, start time.Time, out io.Writer) (int64, int64, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, total, err
	}
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, total, err
	}
	defer res.Body.Close()
	switch {
	case offset == 0 && res.StatusCode == http.StatusOK:
		if res.ContentLength > 0 {
			total = res.ContentLength
		}
	case offset > 0 && res.StatusCode == http.StatusPartialContent:
		m := reContentRange.FindStringSubmatch(res.Header.Get("Content-Range"))
		if m == nil || m[1] != strconv.FormatInt(offset, 10) {
			return 0, total, errNoResume
		}
		total, _ = strconv.ParseInt(m[3], 10, 64)
	case offset > 0 && res.StatusCode == http.StatusOK:
		return 0, total, errNoResume
	default:
		return 0, total, fmt.Errorf("download failed: %s", res.Status)
	}

	var got atomic.Int64
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{})
	defer close(done)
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
					n := offset + got.Load()
					rate := humanBytes(int64(float64(n) / now.Sub(start).Seconds()))
					if total > 0 {
						fmt.Fprintf(out, "  %s of %s (%s/s)\n", humanBytes(n), humanBytes(total), rate)
					} else {
						fmt.Fprintf(out, "  %s (%s/s)\n", humanBytes(n), rate)
					}
				}
			}
		}
	}()

	n, err := io.Copy(w, &progressReader{r: io.LimitReader(res.Body, limit-offset), got: &got, last: &last})
	if err != nil {
		if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
			return n, total, cause
		}
		return n, total, err
	}
	if total > 0 && offset+n != total {
		return n, total, fmt.Errorf("the connection closed with %s still to come", humanBytes(total-offset-n))
	}
	return n, total, nil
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

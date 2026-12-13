package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// errBackupChanged is a resume refused because the object is no longer the one the download started on.
var errBackupChanged = errors.New("the backup in the bucket changed during the download")

// resumingBody reads an HTTP object for a consumer that sets the pace (pg_restore reading a dump as it restores it).
// A connection that's cut, or that sends nothing for downloadStall while the consumer is waiting on it, is opened
// again from where it stopped (an HTTP Range request, held to the same object by its ETag). Time the consumer spends
// on its own work doesn't count as a stall. It gives up after downloadTries failures in a row with nothing arriving
// in between, and keeps the reason in err, since whoever runs the consumer only sees the consumer's own failure.
type resumingBody struct {
	ctx   context.Context
	url   string
	out   io.Writer
	retry time.Duration // the wait before trying again; downloads use 10 seconds
	stall time.Duration // how long a read may wait on the network: downloadStall

	body   io.ReadCloser
	conn   context.Context // the current connection's, cancelled with errDownloadStalled on a stall
	cancel context.CancelCauseFunc
	got    int64
	total  int64 // -1 when the server didn't say
	etag   string
	fails  int   // failures in a row with nothing arriving in between
	err    error // why the download ended early, once it has
}

func newResumingBody(ctx context.Context, url string, out io.Writer) *resumingBody {
	return &resumingBody{ctx: ctx, url: url, out: out, retry: 10 * time.Second, stall: downloadStall, total: -1}
}

// open (re)connects from r.got.
func (r *resumingBody) open() error {
	ctx, cancel := context.WithCancelCause(r.ctx)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.url, nil)
	if err != nil {
		cancel(nil)
		return errors.New("bad download link")
	}
	if r.got > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", r.got))
		if r.etag != "" {
			req.Header.Set("If-Match", r.etag)
		}
	}
	res, err := http.DefaultClient.Do(req)
	// net/http errors quote the URL, and a pre-signed URL is a credential: keep only the cause.
	var uerr *url.Error
	if errors.As(err, &uerr) {
		err = uerr.Err
	}
	if err != nil {
		cancel(nil)
		return err
	}
	fail := func(e error) error {
		res.Body.Close()
		cancel(nil)
		return e
	}
	switch {
	case r.got == 0 && res.StatusCode == http.StatusOK:
		if res.ContentLength > 0 {
			r.total = res.ContentLength
		}
		r.etag = res.Header.Get("ETag")
	case r.got > 0 && res.StatusCode == http.StatusPartialContent:
		m := reContentRange.FindStringSubmatch(res.Header.Get("Content-Range"))
		if m == nil || m[1] != strconv.FormatInt(r.got, 10) {
			return fail(errNoResume)
		}
		if total, _ := strconv.ParseInt(m[3], 10, 64); r.total > 0 && total != r.total {
			return fail(errBackupChanged)
		}
	case r.got > 0 && res.StatusCode == http.StatusPreconditionFailed:
		return fail(errBackupChanged)
	case r.got > 0 && res.StatusCode == http.StatusOK:
		return fail(errNoResume)
	default:
		body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
		return fail(fmt.Errorf("status %d: %s", res.StatusCode, bytes.TrimSpace(body)))
	}
	r.body, r.conn, r.cancel = res.Body, ctx, cancel
	return nil
}

func (r *resumingBody) closeBody() {
	if r.body != nil {
		r.body.Close()
		r.cancel(nil)
		r.body, r.conn, r.cancel = nil, nil, nil
	}
}

// failed counts a failure and reports whether to try again; when not, the download has ended with r.err.
func (r *resumingBody) failed(err error) bool {
	r.closeBody()
	r.fails++
	if r.ctx.Err() != nil {
		r.err = r.ctx.Err()
		return false
	}
	if errors.Is(err, errNoResume) || errors.Is(err, errBackupChanged) {
		r.err = fmt.Errorf("cut off at %s: %w", r.progress(), err)
		return false
	}
	if r.fails >= downloadTries {
		r.err = fmt.Errorf("cut off at %s, and gave up after %d tries: %w", r.progress(), r.fails, err)
		return false
	}
	fmt.Fprintf(r.out, "  download interrupted at %s (%v); continuing in %s (try %d of %d)\n", r.progress(), err, r.retry, r.fails+1, downloadTries)
	return true
}

func (r *resumingBody) progress() string {
	if r.total > 0 {
		return fmt.Sprintf("%s of %s", humanBytes(r.got), humanBytes(r.total))
	}
	return humanBytes(r.got)
}

func (r *resumingBody) Read(p []byte) (int, error) {
	if r.err != nil {
		return 0, r.err
	}
	for {
		if r.body == nil {
			select {
			case <-r.ctx.Done():
				r.err = r.ctx.Err()
				return 0, r.err
			case <-time.After(r.retry):
			}
			if err := r.open(); err != nil {
				if r.failed(err) {
					continue
				}
				return 0, r.err
			}
		}
		// Only time spent waiting on the network counts towards a stall.
		cancel := r.cancel
		stall := time.AfterFunc(r.stall, func() { cancel(errDownloadStalled) })
		n, err := r.body.Read(p)
		stall.Stop()
		r.got += int64(n)
		if n > 0 {
			r.fails = 0
		}
		switch {
		case err == nil:
			return n, nil
		case err == io.EOF && (r.total < 0 || r.got == r.total):
			return n, io.EOF
		case err == io.EOF:
			err = fmt.Errorf("the connection closed with %s still to come", humanBytes(r.total-r.got))
		default:
			if c := context.Cause(r.conn); r.ctx.Err() == nil && c != nil && !errors.Is(c, context.Canceled) {
				err = c
			}
		}
		if !r.failed(err) {
			return n, r.err
		}
		if n > 0 {
			return n, nil
		}
	}
}

func (r *resumingBody) Close() error {
	r.closeBody()
	return nil
}

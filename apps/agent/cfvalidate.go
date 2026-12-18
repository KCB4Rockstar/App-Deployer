package main

// Checks for applyCloudflared (cftunnel.go), kept out of that Linux-only file so they're compiled and tested on every
// platform: a pattern Go can't compile panics when the agent starts.

import "regexp"

var (
	reCfVersion = regexp.MustCompile(`^\d{4}\.\d{1,2}\.\d{1,3}$`)
	reCfURL     = regexp.MustCompile(`^https://github\.com/cloudflare/cloudflared/releases/download/[0-9.]+/cloudflared-linux-(amd64|arm64)$`)
	reCfToken   = regexp.MustCompile(`^[A-Za-z0-9+/=_-]+$`) // Go allows repeat counts up to 1000, so the length is checked apart
	reCfVerOut  = regexp.MustCompile(`version (\d{4}\.\d{1,2}\.\d{1,3})`)
)

// validCfToken: a tunnel token as Cloudflare gives it (base64), 20 to 4000 characters.
func validCfToken(t string) bool {
	return len(t) >= 20 && len(t) <= 4000 && reCfToken.MatchString(t)
}

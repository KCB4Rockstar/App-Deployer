package main

import (
	"strings"
	"testing"
)

func TestCloudflaredChecks(t *testing.T) {
	if !validCfToken("eyJhIjoiYWJjIiwidCI6IjEyMyJ9eyJhIjoiYWJj") || !validCfToken(strings.Repeat("a", 4000)) {
		t.Error("a valid token was refused")
	}
	for _, bad := range []string{"", "short", strings.Repeat("a", 4001), "has spaces in it, twenty+"} {
		if validCfToken(bad) {
			t.Errorf("accepted %q", bad)
		}
	}
	if !reCfVersion.MatchString("2026.12.2") || reCfVersion.MatchString("v2026.12.2") {
		t.Error("version check")
	}
	if !reCfURL.MatchString("https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64") ||
		reCfURL.MatchString("https://example.com/cloudflared-linux-amd64") {
		t.Error("url check")
	}
	if m := reCfVerOut.FindStringSubmatch("cloudflared version 2026.12.2 (built 2026-12-10)"); m == nil || m[1] != "2026.12.2" {
		t.Error("version output")
	}
}

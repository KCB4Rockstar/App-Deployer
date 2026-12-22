//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// listImages: every Docker image on the server, its size, and the containers made from it, for the dashboard's
// cleanup report. Only reads; nothing is removed here.

type imageInfo struct {
	ID         string           `json:"id"`
	Tags       []string         `json:"tags"`
	SizeBytes  int64            `json:"sizeBytes"`
	Created    string           `json:"created"`
	Containers []imageContainer `json:"containers"`
}

type imageContainer struct {
	Name  string `json:"name"`
	State string `json:"state"`
}

func listImages(ctx context.Context) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ids, err := dockerLines(ctx, "image", "ls", "-aq", "--no-trunc")
	if err != nil {
		return nil, err
	}
	images := map[string]*imageInfo{}
	order := []string{}
	if len(ids) > 0 {
		args := append([]string{"image", "inspect", "--format", `{{.Id}}	{{.Size}}	{{.Created}}	{{json .RepoTags}}`}, unique(ids)...)
		lines, err := dockerLines(ctx, args...)
		if err != nil {
			return nil, err
		}
		for _, l := range lines {
			f := strings.SplitN(l, "\t", 4)
			if len(f) < 4 {
				continue
			}
			size, _ := strconv.ParseInt(f[1], 10, 64)
			var tags []string
			_ = json.Unmarshal([]byte(f[3]), &tags)
			if tags == nil {
				tags = []string{}
			}
			if _, ok := images[f[0]]; !ok {
				order = append(order, f[0])
			}
			images[f[0]] = &imageInfo{ID: f[0], Tags: tags, SizeBytes: size, Created: f[2], Containers: []imageContainer{}}
		}
	}
	cids, err := dockerLines(ctx, "ps", "-aq", "--no-trunc")
	if err != nil {
		return nil, err
	}
	if len(cids) > 0 {
		args := append([]string{"inspect", "--format", `{{.Image}}	{{.Name}}	{{.State.Status}}`}, cids...)
		lines, err := dockerLines(ctx, args...)
		if err != nil {
			return nil, err
		}
		for _, l := range lines {
			f := strings.SplitN(l, "\t", 3)
			if len(f) < 3 {
				continue
			}
			if img, ok := images[f[0]]; ok {
				img.Containers = append(img.Containers, imageContainer{Name: strings.TrimPrefix(f[1], "/"), State: f[2]})
			}
		}
	}
	out := make([]*imageInfo, 0, len(order))
	for _, id := range order {
		out = append(out, images[id])
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	return map[string]string{"images": string(b)}, nil
}

func dockerLines(ctx context.Context, args ...string) ([]string, error) {
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = 10 * time.Second // a child that keeps the output open (a daemon it started) can't hold us past the timeout
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("docker %s: %v: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	var lines []string
	sc := bufio.NewScanner(&stdout)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		if l := strings.TrimSpace(sc.Text()); l != "" {
			lines = append(lines, l)
		}
	}
	return lines, nil
}

func unique(xs []string) []string {
	seen := map[string]bool{}
	out := xs[:0:0]
	for _, x := range xs {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

// pruneImages (agents from 0.42.0): removes the Docker images no container uses, running or stopped, so each
// deployment's current image and the previous release's (kept, stopped, for going back) stay. It runs as a task, so it
// never overlaps a deploy (which pulls its image before making its container). Docker's own output is the task's
// output; its last line is "Total reclaimed space".
func pruneImages(ctx context.Context, out io.Writer) error {
	fmt.Fprintln(out, "Removing Docker images that no container uses (running or stopped)...")
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	return docker(ctx, out, "image", "prune", "--all", "--force")
}

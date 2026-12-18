//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
)

// Local machines (at a client's site) run their containers on the host's network instead of the deployer network. Their
// Postgres listens on localhost for the pm2 apps already there, and the machine's firewall may refuse anything coming
// from a Docker network, so containers that share the host's network reach it the way pm2 does, with nothing about
// Postgres or the firewall changed. Caddy listens on 127.0.0.1:8090 only (the tunnel brings traffic to it; nginx
// keeps ports 80/443), Meilisearch on 127.0.0.1:7701 (a pm2 Meilisearch may hold 7700), and each backend container
// gets its own port in 3100-3199 so a new version can start beside the old one.
//
// The caddy-local and meilisearch-local setup steps write the marker; nothing else switches a machine to this mode.

const (
	hostNetMarker   = "/opt/deployer/hostnet"
	localCaddyPort  = 8090
	localMeiliPort  = 7701
	localPortFirst  = 3100
	localPortLast   = 3199
	labelHostPort   = "deployer.port"
	localMeiliHost  = "127.0.0.1"
	localCaddyHost  = "127.0.0.1"
	localApiBindTip = "Another program may be using ports 3100-3199."
)

func hostNet() bool {
	_, err := os.Stat(hostNetMarker)
	return err == nil
}

// networkArgs are the docker run arguments that put a container on this machine's network.
func networkArgs() []string {
	if hostNet() {
		return []string{"--network", "host"}
	}
	return []string{"--network", "deployer"}
}

// freeHostPort picks a port in 3100-3199 that no container of the agent's holds (running or kept for a rollback, as
// starting it again brings its port back) and nothing on the machine listens on.
func freeHostPort(ctx context.Context) (int, error) {
	cs, err := managedContainers(ctx, "", "")
	if err != nil {
		return 0, err
	}
	taken := map[int]bool{}
	for _, c := range cs {
		if p, err := strconv.Atoi(c.Labels[labelHostPort]); err == nil {
			taken[p] = true
		}
	}
	for p := localPortFirst; p <= localPortLast; p++ {
		if !taken[p] && !canConnect("127.0.0.1", p) {
			return p, nil
		}
	}
	return 0, errors.New("no free port in 3100-3199 for the new container. " + localApiBindTip)
}

// apiAddr is where a backend container answers: its address on the deployer network, or its own port on this machine.
func apiAddr(ctx context.Context, name string) string {
	if hostNet() {
		p, _ := dockerOut(ctx, "inspect", "-f", `{{index .Config.Labels "`+labelHostPort+`"}}`, name)
		if _, err := strconv.Atoi(p); err != nil {
			return ""
		}
		return "127.0.0.1:" + p
	}
	if ip := containerIP(ctx, name); ip != "" {
		return fmt.Sprintf("%s:%d", ip, apiPort)
	}
	return ""
}

// meiliAddr is where the agent and the containers reach deployer-meili.
func meiliAddr(ctx context.Context) string {
	if hostNet() {
		return fmt.Sprintf("%s:%d", localMeiliHost, localMeiliPort)
	}
	if ip := containerIP(ctx, "deployer-meili"); ip != "" {
		return ip + ":7700"
	}
	return ""
}

// containerByHostPort finds the agent's container that holds a port on this machine (for a Caddy upstream such as
// 127.0.0.1:3101).
func containerByHostPort(cs []containerInfo, port string) string {
	for _, c := range cs {
		if c.Labels[labelHostPort] == port {
			return c.Name
		}
	}
	return ""
}

//go:build linux

package main

// Mirrors packages/shared/src/agent-protocol.ts. Field names and nullability must match the zod schemas there;
// protocol.schema.json (generated from them) is the reference. Pointer fields serialize as null when unset.

const protocolVersion = 1

type HostFacts struct {
	Hostname      string  `json:"hostname"`
	OS            string  `json:"os"`
	Kernel        string  `json:"kernel"`
	Arch          string  `json:"arch"`
	CPUs          int     `json:"cpus"`
	MemTotalBytes uint64  `json:"memTotalBytes"`
	PublicIP      *string `json:"publicIp"`
}

type Hello struct {
	Type         string    `json:"type"` // "hello"
	Protocol     int       `json:"protocol"`
	AgentVersion string    `json:"agentVersion"`
	Facts        HostFacts `json:"facts"`
}

type DiskUsage struct {
	Mount      string `json:"mount"`
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
}

type Heartbeat struct {
	Type          string      `json:"type"` // "heartbeat"
	UptimeSeconds float64     `json:"uptimeSeconds"`
	Load1         float64     `json:"load1"`
	MemUsedBytes  uint64      `json:"memUsedBytes"`
	Disks         []DiskUsage `json:"disks"`
}

type Pm2Process struct {
	Name          string   `json:"name"`
	PmID          int      `json:"pmId"`
	Status        string   `json:"status"`
	Cwd           *string  `json:"cwd"`
	Script        *string  `json:"script"`
	NodeVersion   *string  `json:"nodeVersion"`
	Restarts      int      `json:"restarts"`
	UptimeSeconds *float64 `json:"uptimeSeconds"`
	MemoryBytes   uint64   `json:"memoryBytes"`
	CPUPercent    float64  `json:"cpuPercent"`
	Port          *int     `json:"port"`
	User          *string  `json:"user"`
}

type NginxSite struct {
	File        string   `json:"file"`
	ServerNames []string `json:"serverNames"`
	Listen      []string `json:"listen"`
	SSL         bool     `json:"ssl"`
	Root        *string  `json:"root"`
	ProxyPass   *string  `json:"proxyPass"`
}

type DockerInfo struct {
	Available bool    `json:"available"`
	Version   *string `json:"version"`
}

type MeiliInfo struct {
	Running bool    `json:"running"`
	Version *string `json:"version"`
}

type Inventory struct {
	Type        string       `json:"type"` // "inventory"
	CollectedAt string       `json:"collectedAt"`
	Pm2         []Pm2Process `json:"pm2"`
	Pm2Error    *string      `json:"pm2Error"`
	Nginx       []NginxSite  `json:"nginx"`
	NginxError  *string      `json:"nginxError"`
	Docker      DockerInfo   `json:"docker"`
	Meilisearch MeiliInfo    `json:"meilisearch"`
}

type CommandResult struct {
	Type  string  `json:"type"` // "commandResult"
	ID    string  `json:"id"`
	OK    bool    `json:"ok"`
	Error *string `json:"error"`
}

// serverMessage is the union of everything the control plane sends; unused fields stay zero.
type serverMessage struct {
	Type             string `json:"type"` // "welcome" | "command"
	ServerID         string `json:"serverId"`
	HeartbeatSeconds int    `json:"heartbeatSeconds"`
	InventorySeconds int    `json:"inventorySeconds"`
	ID               string `json:"id"`
	Name             string `json:"name"`
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

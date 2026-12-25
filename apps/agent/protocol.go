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
	WSL           bool    `json:"wsl"` // running in WSL on a Windows machine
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

type DockerInfo struct {
	Available bool    `json:"available"`
	Version   *string `json:"version"`
}

type MeiliInfo struct {
	Running bool    `json:"running"`
	Version *string `json:"version"`
}

type Inventory struct {
	Type        string `json:"type"` // "inventory"
	CollectedAt string `json:"collectedAt"`
	// pm2, nginx and Meilisearch aren't looked at from 0.39.0: always empty, kept for dashboards that still read them.
	Pm2         []struct{}          `json:"pm2"`
	Pm2Error    *string             `json:"pm2Error"`
	Nginx       []struct{}          `json:"nginx"`
	NginxError  *string             `json:"nginxError"`
	Docker      DockerInfo          `json:"docker"`
	Meilisearch MeiliInfo           `json:"meilisearch"`
	Setup       []SetupCheck        `json:"setup"`
	Deployments []DeployedContainer `json:"deployments"`
	Tunnel      *TunnelStatus       `json:"tunnel,omitempty"`      // local servers only (tunnel.go)
	Cloudflared *CloudflaredStatus  `json:"cloudflared,omitempty"` // local servers with Cloudflare Tunnel (cftunnel.go)
	Databases   []LocalDatabase     `json:"databases"`             // from the deployments' env files (localbackup.go)
	PgDump      *string             `json:"pgDump"`                // the pg_dump local backups would use
	Usage       *UsageReport        `json:"usage,omitempty"`       // each client's folder sizes (usage.go)
	// The machine's private IPv4 addresses, for local network access (lan.go, from 0.18.0).
	LanAddresses []string `json:"lanAddresses,omitempty"`
	// Its hostname and whether <hostname>.local is answered (from 0.19.0).
	LocalName *LocalName `json:"localName,omitempty"`
}

type DeployedContainer struct {
	Code      string  `json:"code"`
	Component string  `json:"component"`
	Container string  `json:"container"`
	Image     string  `json:"image"`
	Version   string  `json:"version"`
	State     string  `json:"state"`
	Health    *string `json:"health"`
	StartedAt *string `json:"startedAt"`
	Live      bool    `json:"live"`
	// The running container's memory use (from 0.17.0).
	MemoryBytes *uint64 `json:"memoryBytes,omitempty"`
}

type SetupCheck struct {
	Step   string  `json:"step"`  // updates | swap | docker | caddy | caddy-local | postgres-local | wsl-mirrored
	State  string  `json:"state"` // done | missing | blocked
	Detail *string `json:"detail"`
}

type CommandOutput struct {
	Type  string `json:"type"` // "commandOutput"
	ID    string `json:"id"`
	Chunk string `json:"chunk"`
}

type CommandResult struct {
	Type  string            `json:"type"` // "commandResult"
	ID    string            `json:"id"`
	OK    bool              `json:"ok"`
	Error *string           `json:"error"`
	Data  map[string]string `json:"data,omitempty"`
}

// serverMessage is the union of everything the control plane sends; unused fields stay zero.
type serverMessage struct {
	Type             string      `json:"type"` // "welcome" | "command"
	ServerID         string      `json:"serverId"`
	HeartbeatSeconds int         `json:"heartbeatSeconds"`
	InventorySeconds int         `json:"inventorySeconds"`
	ID               string      `json:"id"`
	Name             string      `json:"name"`
	Args             commandArgs `json:"args"`
}

type commandArgs struct {
	Steps   []string `json:"steps"`   // runSetup
	Version string   `json:"version"` // updateAgent
	Sha256  string   `json:"sha256"`  // updateAgent

	Deploy           *deploySpec            `json:"deploy"`
	ComponentAction  *componentActionSpec   `json:"componentAction"`
	RemoveDeployment *removeSpec            `json:"removeDeployment"`
	BackupDatabase   *backupSpec            `json:"backupDatabase"`
	RestoreDatabase  *restoreSpec           `json:"restoreDatabase"`
	ReadRequestStats *requestStatsSpec      `json:"readRequestStats"`
	PackFiles        *packDeployedFilesSpec `json:"packFiles"`
	UnpackFiles      *unpackFilesSpec       `json:"unpackFiles"`
	ReadErrorLogs    *readLogsSpec          `json:"readErrorLogs"`
	ApplyTunnel      *applyTunnelSpec       `json:"applyTunnel"`
	ApplyCloudflared *applyCloudflaredSpec  `json:"applyCloudflared"`
	ApplyVirtualDirs *applyVirtualDirsSpec  `json:"applyVirtualDirs"`
	LocalBackup      *localBackupSpec       `json:"localBackup"`
	UploadLocal      *uploadLocalSpec       `json:"uploadLocalBackup"`
	ReadLiveLog      *liveLogSpec           `json:"readLiveLog"`
	RemoveComponent  *removeComponentSpec   `json:"removeComponent"`
	LocalDatabase    *localDatabaseSpec     `json:"localDatabase"`
	LanAccess        *lanAccessSpec         `json:"lanAccess"`
	ReadTableSizes   *tableSizesSpec        `json:"readTableSizes"`
	SetLocalName     *localNameSpec         `json:"setLocalName"`
	MoveDatabase     *moveDatabaseSpec      `json:"moveDatabase"`
	DeleteLocalDump  *deleteDumpSpec        `json:"deleteLocalDump"`
	ReadPostgres     *readPostgresSpec      `json:"readPostgres"`
	ReadDiskUsage    *diskUsageSpec         `json:"readDiskUsage"`
	DeploySite       *deploySiteSpec        `json:"deploySite"`
	RemoveSite       *removeSiteSpec        `json:"removeSite"`
	ControlURLs      []string               `json:"controlUrls"` // setControlUrls
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

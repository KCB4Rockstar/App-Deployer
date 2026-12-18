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
	// Windows: run by pm2 for Windows on the machine WSL runs on; only read (see windows.go).
	Windows bool `json:"windows,omitempty"`
	// Where pm2 writes the app's error output; for readErrorLogs, not sent in the inventory.
	errLog string
	outLog string
	// winListeners: for a pm2 for Windows app, the Windows processes (its own or a child's) listening on a port, so
	// a stop can end a child pm2 left running (from 0.24.0).
	winListeners []int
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
	Type        string              `json:"type"` // "inventory"
	CollectedAt string              `json:"collectedAt"`
	Pm2         []Pm2Process        `json:"pm2"`
	Pm2Error    *string             `json:"pm2Error"`
	Nginx       []NginxSite         `json:"nginx"`
	NginxError  *string             `json:"nginxError"`
	Docker      DockerInfo          `json:"docker"`
	Meilisearch MeiliInfo           `json:"meilisearch"`
	Setup       []SetupCheck        `json:"setup"`
	Deployments []DeployedContainer `json:"deployments"`
	Tunnel      *TunnelStatus       `json:"tunnel,omitempty"`      // local servers only (tunnel.go)
	Cloudflared *CloudflaredStatus  `json:"cloudflared,omitempty"` // local servers with Cloudflare Tunnel (cftunnel.go)
	Databases   []LocalDatabase     `json:"databases"`             // from the pm2 apps' .env files (localbackup.go)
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
	Step   string  `json:"step"`  // updates | swap | docker | caddy | meilisearch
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
	ReportSeeds      *reportSeedsSpec       `json:"reportSeeds"`
	RemoveDeployment *removeSpec            `json:"removeDeployment"`
	BackupDatabase   *backupSpec            `json:"backupDatabase"`
	RestoreDatabase  *restoreSpec           `json:"restoreDatabase"`
	ReadLegacyEnv    *legacyEnvSpec         `json:"readLegacyEnv"`
	Pm2Action        *pm2ActionSpec         `json:"pm2Action"`
	PackLegacyFiles  *packFilesSpec         `json:"packLegacyFiles"`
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
	CopyLegacyFiles  *copyLegacyFilesSpec   `json:"copyLegacyFiles"`
	LocalDatabase    *localDatabaseSpec     `json:"localDatabase"`
	LanAccess        *lanAccessSpec         `json:"lanAccess"`
	ReadTableSizes   *tableSizesSpec        `json:"readTableSizes"`
	SetLocalName     *localNameSpec         `json:"setLocalName"`
	ServerCleanup    *serverCleanupSpec     `json:"serverCleanup"`
	MoveDatabase     *moveDatabaseSpec      `json:"moveDatabase"`
	DeleteLocalDump  *deleteDumpSpec        `json:"deleteLocalDump"`
	ControlURLs      []string               `json:"controlUrls"` // setControlUrls
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

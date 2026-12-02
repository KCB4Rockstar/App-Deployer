// Messages exchanged between vec-agent (Go, on each server) and the control plane over one outbound WebSocket.
// Every message is a JSON object with a `type`. The agent only ever runs commands from `CommandName`; there is no
// free-form shell. The Go structs in apps/agent/protocol.go mirror these shapes; `pnpm protocol:schema` writes the
// JSON Schema both sides are checked against.
import {z} from 'zod'

export const PROTOCOL_VERSION = 1

// ---- agent -> control plane -------------------------------------------------------------------------------------

export const HostFacts = z.object({
  hostname: z.string(),
  os: z.string(), // e.g. "Ubuntu 22.04.4 LTS"
  kernel: z.string(),
  arch: z.string(),
  cpus: z.number().int(),
  memTotalBytes: z.number(),
  publicIp: z.string().nullable(),
})
export type HostFacts = z.infer<typeof HostFacts>

export const Hello = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  agentVersion: z.string(),
  facts: HostFacts,
})

export const DiskUsage = z.object({mount: z.string(), totalBytes: z.number(), usedBytes: z.number()})

export const Heartbeat = z.object({
  type: z.literal('heartbeat'),
  uptimeSeconds: z.number(),
  load1: z.number(),
  memUsedBytes: z.number(),
  disks: z.array(DiskUsage),
})
export type Heartbeat = z.infer<typeof Heartbeat>

/** One pm2 process, from `pm2 jlist`. */
export const Pm2Process = z.object({
  name: z.string(),
  pmId: z.number().int(),
  status: z.string(), // online | stopped | errored | ...
  cwd: z.string().nullable(),
  script: z.string().nullable(),
  nodeVersion: z.string().nullable(),
  restarts: z.number().int(),
  uptimeSeconds: z.number().nullable(),
  memoryBytes: z.number(),
  cpuPercent: z.number(),
  /** PORT from the process env when pm2 exposes it. */
  port: z.number().int().nullable(),
  user: z.string().nullable(),
})
export type Pm2Process = z.infer<typeof Pm2Process>

/** One `server { }` block from an enabled nginx site. */
export const NginxSite = z.object({
  file: z.string(),
  serverNames: z.array(z.string()),
  listen: z.array(z.string()),
  ssl: z.boolean(),
  root: z.string().nullable(),
  proxyPass: z.string().nullable(),
})
export type NginxSite = z.infer<typeof NginxSite>

export const Inventory = z.object({
  type: z.literal('inventory'),
  collectedAt: z.string(), // ISO time on the agent
  pm2: z.array(Pm2Process),
  /** Set when pm2 couldn't be read (not installed, permission error). */
  pm2Error: z.string().nullable(),
  nginx: z.array(NginxSite),
  nginxError: z.string().nullable(),
  docker: z.object({available: z.boolean(), version: z.string().nullable()}),
  meilisearch: z.object({running: z.boolean(), version: z.string().nullable()}),
})
export type Inventory = z.infer<typeof Inventory>

export const CommandResult = z.object({
  type: z.literal('commandResult'),
  id: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
})

export const AgentMessage = z.discriminatedUnion('type', [Hello, Heartbeat, Inventory, CommandResult])
export type AgentMessage = z.infer<typeof AgentMessage>

// ---- control plane -> agent -------------------------------------------------------------------------------------

export const Welcome = z.object({
  type: z.literal('welcome'),
  serverId: z.string(),
  heartbeatSeconds: z.number().int(),
  inventorySeconds: z.number().int(),
})

/** The complete list of things the agent will do when asked. Phase 1 is read-only. */
export const CommandName = z.enum(['refreshInventory'])
export type CommandName = z.infer<typeof CommandName>

export const Command = z.object({
  type: z.literal('command'),
  id: z.string(),
  name: CommandName,
})

export const ServerMessage = z.discriminatedUnion('type', [Welcome, Command])
export type ServerMessage = z.infer<typeof ServerMessage>

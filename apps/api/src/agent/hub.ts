// The agent endpoint. Each server's agent dials in over one WebSocket with its own bearer token, then sends
// hello → heartbeats → inventories. This listener runs on its own port (AGENT_PORT), so it can be public while the
// dashboard API stays on Tailscale.
import {observeInventory} from '../deploy/backendEvents.ts'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {agentRelease} from './release.ts'
import {env} from '../env.ts'
import Fastify, {type FastifyInstance} from 'fastify'
import websocket from '@fastify/websocket'
import type {WebSocket} from 'ws'
import {eq, and, lt, ne, notInArray, sql} from 'drizzle-orm'
import {AgentMessage, PROTOCOL_VERSION, type CommandArgs, type CommandName, type ServerMessage} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {hashToken} from '../crypto.ts'
import {audit} from '../audit.ts'
import {finishSelfDeploy} from '../deploy/selfDeploy.ts'
import {siteZipAgentRoute} from '../deploy/siteUploads.ts'

const HEARTBEAT_SECONDS = 15
const INVENTORY_SECONDS = 120
/** An agent that misses this many heartbeats is shown offline even if its socket hasn't closed yet. */
const OFFLINE_AFTER_MS = HEARTBEAT_SECONDS * 4 * 1000

const connections = new Map<string, WebSocket>()

/**
 * Commands a control-plane job is waiting on (see runCommand). Keyed by command id; their output is appended to the
 * job's task row. Kept across reconnects: the agent finishes a command through a dropped connection and reports it
 * on the next one.
 */
export type CommandOutcome = {ok: boolean; error: string | null; data?: Record<string, string> | null}
const pending = new Map<string, {taskId: string; resolve: (r: CommandOutcome) => void}>()

/** Task kinds run by the control plane itself (they call agent commands along the way). */
export const JOB_KINDS = ['provision', 'deploy', 'componentAction', 'removeDeployment', 'backup', 'restore', 'migration', 'domain', 'move', 'dbmove', 'cfTunnel', 'site'] as const

/**
 * Runs an agent command as one step of a job and waits for its result. The command's output goes into the job's
 * task row. Gives up after `timeoutMs` (the agent may have restarted and lost the command).
 */
export function runCommand(
  serverId: string,
  taskId: string,
  name: CommandName,
  args: CommandArgs,
  timeoutMs: number,
  /** The command's id; by default a new one. A deploy of the dashboard itself uses its task's id (selfDeploy.ts). */
  commandId: string = randomUUID(),
): Promise<CommandOutcome> {
  const id = commandId
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ok: false, error: `No result from the agent after ${Math.round(timeoutMs / 60_000)} minutes.`})
    }, timeoutMs)
    pending.set(id, {
      taskId,
      resolve: (r) => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(r)
      },
    })
    if (!sendCommand(serverId, name, args, id)) pending.get(id)!.resolve({ok: false, error: 'The agent is not connected.'})
  })
}

export function isConnected(serverId: string) {
  return connections.has(serverId)
}

/**
 * Sends one of the agent's typed commands. Returns false if the agent isn't connected. Long-running commands pass
 * the id of their server_tasks row, so the output and result the agent sends back land on it.
 */
export function sendCommand(serverId: string, name: CommandName, args?: CommandArgs, id: string = randomUUID()): boolean {
  const socket = connections.get(serverId)
  if (!socket) return false
  send(socket, {type: 'command', id, name, ...(args ? {args} : {})})
  return true
}

/** Task output kept per task; older output is dropped from the front past this. */
const MAX_TASK_OUTPUT = 1_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Appends to a task's output, keeping the last MAX_TASK_OUTPUT characters. */
export async function appendTaskOutput(taskId: string, chunk: string, serverId?: string) {
  const t = schema.serverTasks
  await db
    .update(t)
    .set({output: sql`right(${t.output} || ${chunk}, ${MAX_TASK_OUTPUT})`})
    .where(serverId ? and(eq(t.id, taskId), eq(t.serverId, serverId)) : eq(t.id, taskId))
}

function send(socket: WebSocket, msg: ServerMessage) {
  socket.send(JSON.stringify(msg))
}

/**
 * Tasks can't finish without their agent. Setup keeps running on the server through a dropped connection, so if
 * the agent comes back and reports, the result replaces this. An agent update ends with the agent restarting, but
 * it reports success first, so a disconnect without a result really did fail.
 */
async function failRunningTasks(serverId: string) {
  // Jobs run by the control plane wait for their command's result themselves (runCommand), so they're left alone.
  await db
    .update(schema.serverTasks)
    .set({status: 'failed', error: 'The agent disconnected before reporting a result.', finishedAt: new Date()})
    .where(
      and(
        eq(schema.serverTasks.serverId, serverId),
        eq(schema.serverTasks.status, 'running'),
        notInArray(schema.serverTasks.kind, [...JOB_KINDS]),
      ),
    )
}

/** The agent endpoint on a listener of its own (AGENT_PORT). */
export async function startAgentHub(port: number) {
  const app = Fastify({logger: {level: 'info'}, trustProxy: true})
  app.get('/healthz', async () => ({ok: true}))
  await agentRoutes(app)
  await app.listen({port, host: env.AGENT_HOST})
  return app
}

/**
 * The agent endpoint's routes (WebSocket, install scripts, binaries), on its own listener or on the dashboard's
 * (AGENT_PORT=0, one address for everything: the dashboard's image).
 */
export async function agentRoutes(app: FastifyInstance) {
  await app.register(websocket, {options: {maxPayload: 4 * 1024 * 1024}})

  // Install script and agent binaries, so `curl … | sudo bash` on a new server only needs this one host.
  const agentDir = new URL('../../../agent/', import.meta.url)
  app.get('/agent/install.sh', async (_req, reply) => {
    const script = await readFile(new URL('install.sh', agentDir), 'utf8')
    const base = env.AGENT_PUBLIC_URL.replace(/^ws/, 'http').replace(/\/agent\/ws$/, '')
    reply.type('text/x-shellscript').send(script.replaceAll('__CONTROL_PLANE__', base))
  })
  // Windows machines at a client's site: sets up WSL with its own Ubuntu and runs install.sh inside it.
  app.get('/agent/install.ps1', async (_req, reply) => {
    const script = await readFile(new URL('install.ps1', agentDir), 'utf8')
    const base = env.AGENT_PUBLIC_URL.replace(/^ws/, 'http').replace(/\/agent\/ws$/, '')
    reply.type('text/plain; charset=utf-8').send(script.replaceAll('__CONTROL_PLANE__', base))
  })
  // Served in parts on request (Range), so a machine on a slow link whose connection gets cut can continue where it
  // stopped instead of starting over. The result is checked against /agent/sha256/:arch (install.sh) or the sha256 sent
  // with the update command (the agent).
  app.get<{Params: {arch: string}}>('/agent/download/:arch', async (req, reply) => {
    if (!['amd64', 'arm64'].includes(req.params.arch)) return reply.code(404).send()
    let bin: Buffer
    try {
      bin = await readFile(new URL(`bin/deployer-agent-linux-${req.params.arch}`, agentDir))
    } catch {
      return reply.code(404).send({error: 'agent binary not built; run `make` in apps/agent'})
    }
    reply.header('accept-ranges', 'bytes').type('application/octet-stream')
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!range) return reply.send(bin)
    const start = Number(range[1])
    const end = range[2] ? Math.min(Number(range[2]), bin.length - 1) : bin.length - 1
    if (start >= bin.length || start > end) return reply.code(416).header('content-range', `bytes */${bin.length}`).send()
    return reply.code(206).header('content-range', `bytes ${start}-${end}/${bin.length}`).send(bin.subarray(start, end + 1))
  })
  // Uploaded sites' zips, for the agent that deploys them (deploy/siteUploads.ts).
  siteZipAgentRoute(app)
  app.get<{Params: {arch: string}}>('/agent/sha256/:arch', async (req, reply) => {
    const sha = (await agentRelease())?.sha256[req.params.arch as 'amd64' | 'arm64']
    if (!sha) return reply.code(404).send()
    return reply.type('text/plain').send(`${sha}\n`)
  })

  app.get('/agent/ws', {
    websocket: true,
    preValidation: async (req, reply) => {
      const header = req.headers.authorization ?? ''
      const token = header.startsWith('Bearer ') ? header.slice(7) : ''
      const [server] = token
        ? await db
            .select({id: schema.servers.id, name: schema.servers.name})
            .from(schema.servers)
            .where(eq(schema.servers.agentTokenHash, hashToken(token)))
        : []
      if (!server) return reply.code(401).send({error: 'invalid agent token'})
      ;(req as typeof req & {server_: typeof server}).server_ = server
    },
  }, (socket, req) => {
    const server = (req as typeof req & {server_: {id: string; name: string}}).server_
    const log = req.log.child({server: server.name})

    // One live connection per server: a reconnecting agent replaces its stale socket.
    connections.get(server.id)?.close(4000, 'replaced by a newer connection')
    connections.set(server.id, socket)
    log.info('agent connected')

    send(socket, {
      type: 'welcome',
      serverId: server.id,
      heartbeatSeconds: HEARTBEAT_SECONDS,
      inventorySeconds: INVENTORY_SECONDS,
    })

    // Messages are handled one at a time, in order, so streamed output is appended in the order it was sent.
    let queue = Promise.resolve()
    socket.on('message', (raw) => {
      queue = queue.then(() => handle(raw))
    })

    async function handle(raw: unknown) {
      let msg: AgentMessage
      try {
        msg = AgentMessage.parse(JSON.parse(String(raw)))
      } catch (e) {
        log.warn({err: e}, 'dropping invalid agent message')
        return
      }
      const now = new Date()
      const s = schema.servers
      try {
        switch (msg.type) {
          case 'hello':
            if (msg.protocol !== PROTOCOL_VERSION) log.warn({protocol: msg.protocol}, 'agent protocol differs')
            await db
              .update(s)
              .set({
                agentStatus: 'online',
                agentVersion: msg.agentVersion,
                facts: msg.facts,
                lastSeenAt: now,
                // The agent's own view of its public IP wins over what was typed at registration.
                ...(msg.facts.publicIp ? {publicIp: msg.facts.publicIp} : {}),
              })
              .where(eq(s.id, server.id))
            break
          case 'heartbeat': {
            const {type: _t, ...heartbeat} = msg
            await db.update(s).set({heartbeat, agentStatus: 'online', lastSeenAt: now}).where(eq(s.id, server.id))
            break
          }
          case 'inventory': {
            const {type: _t, ...inventory} = msg
            const [before] = await db.select({inventory: s.inventory}).from(s).where(eq(s.id, server.id))
            await db
              .update(s)
              .set({inventory, inventoryAt: now, agentStatus: 'online', lastSeenAt: now})
              .where(eq(s.id, server.id))
            void observeInventory(server.id, before?.inventory ?? null, msg).catch((e) => log.error({err: e}, 'reading crashes from the inventory failed'))
            break
          }
          case 'commandOutput': {
            if (!UUID.test(msg.id)) break
            const taskId = pending.get(msg.id)?.taskId ?? msg.id
            await appendTaskOutput(taskId, msg.chunk, server.id)
            break
          }
          case 'commandResult': {
            if (!msg.ok) log.warn({command: msg.id, error: msg.error}, 'agent command failed')
            const job = pending.get(msg.id)
            if (job) {
              job.resolve({ok: msg.ok, error: msg.error, data: msg.data ?? null})
              break
            }
            if (!UUID.test(msg.id)) break
            // Not filtered on running: a setup that outlived a dropped connection reports its real outcome here. A result
            // the task already has is skipped: agents (0.40.1+) send recent results again after reconnecting.
            const status = msg.ok ? 'succeeded' : 'failed'
            const [done] = await db
              .update(schema.serverTasks)
              .set({status, error: msg.error, finishedAt: now})
              .where(and(eq(schema.serverTasks.id, msg.id), eq(schema.serverTasks.serverId, server.id), ne(schema.serverTasks.status, status)))
              .returning()
            // A deploy of the dashboard itself, started by the dashboard this one replaced (see selfDeploy.ts).
            if (done) await finishSelfDeploy(done, msg.ok, msg.error ?? null)
            break
          }
        }
      } catch (e) {
        log.error({err: e}, 'failed to store agent message')
      }
    }

    socket.on('close', async () => {
      if (connections.get(server.id) === socket) {
        connections.delete(server.id)
        await db.update(schema.servers).set({agentStatus: 'offline'}).where(eq(schema.servers.id, server.id))
        await failRunningTasks(server.id)
        log.info('agent disconnected')
      }
    })
  })

  // Sockets can die silently (NAT timeouts). Anything quiet for too long is marked offline.
  setInterval(async () => {
    const cutoff = new Date(Date.now() - OFFLINE_AFTER_MS)
    const stale = await db
      .update(schema.servers)
      .set({agentStatus: 'offline'})
      .where(and(eq(schema.servers.agentStatus, 'online'), lt(schema.servers.lastSeenAt, cutoff)))
      .returning({id: schema.servers.id, name: schema.servers.name})
    for (const srv of stale) {
      connections.get(srv.id)?.terminate()
      connections.delete(srv.id)
      await failRunningTasks(srv.id)
      await audit(null, 'agent.timeout', `server:${srv.id}`, {name: srv.name})
    }
  }, HEARTBEAT_SECONDS * 1000).unref()

}

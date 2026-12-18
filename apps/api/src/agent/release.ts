// The agent version this control plane hands out: apps/agent/bin, written by `.\build.ps1` / `make`. Servers running
// an older agent get an "Update agent" button; the agent downloads the binary from /agent/download/:arch and checks
// it against the sha256 sent with the command.
import {createHash} from 'node:crypto'
import {readFile, stat} from 'node:fs/promises'

const binDir = new URL('../../../agent/bin/', import.meta.url)
const ARCHES = ['amd64', 'arm64'] as const

export type AgentRelease = {version: string; sha256: Partial<Record<(typeof ARCHES)[number], string>>}

let cached: {key: string; release: AgentRelease} | null = null

export async function agentRelease(): Promise<AgentRelease | null> {
  try {
    const versionFile = new URL('version.txt', binDir)
    const stats = await Promise.all(
      [versionFile, ...ARCHES.map((a) => new URL(`deployer-agent-linux-${a}`, binDir))].map((u) =>
        stat(u).then((s) => s.mtimeMs, () => 0),
      ),
    )
    const key = stats.join(':')
    if (cached?.key === key) return cached.release
    const version = (await readFile(versionFile, 'utf8')).trim()
    if (!version) return null
    const sha256: AgentRelease['sha256'] = {}
    for (const arch of ARCHES) {
      try {
        sha256[arch] = createHash('sha256').update(await readFile(new URL(`deployer-agent-linux-${arch}`, binDir))).digest('hex')
      } catch {
        // not built for this arch
      }
    }
    cached = {key, release: {version, sha256}}
    return cached.release
  } catch {
    return null
  }
}

/** Compares dotted versions numerically: 0.10.0 > 0.9.1. Anything unparseable sorts first. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return Math.sign(d)
  }
  return 0
}

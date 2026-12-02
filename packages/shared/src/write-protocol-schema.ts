// Writes the agent protocol as JSON Schema next to the Go agent, so both sides are checked against one definition.
import {writeFileSync} from 'node:fs'
import {z} from 'zod'
import {AgentMessage, ServerMessage, PROTOCOL_VERSION} from './agent-protocol.ts'

const out = new URL('../../../apps/agent/protocol.schema.json', import.meta.url)
const schema = {
  protocol: PROTOCOL_VERSION,
  agentMessage: z.toJSONSchema(AgentMessage),
  serverMessage: z.toJSONSchema(ServerMessage),
}
writeFileSync(out, JSON.stringify(schema, null, 2) + '\n')
console.log('wrote', out.pathname)

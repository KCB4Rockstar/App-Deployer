import {test, afterEach} from 'node:test'
import assert from 'node:assert/strict'
import {ApplyCloudflared} from '@deployer/shared'
import {cloudflare, cloudflareWrite} from './cloudflare.ts'

type Call = {method: string; path: string; body: unknown}
const realFetch = globalThis.fetch
let calls: Call[] = []
function stub(handler: (c: Call) => unknown) {
  calls = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const c: Call = {method: init?.method ?? 'GET', path: url.pathname.replace('/client/v4', '') + url.search, body: init?.body ? JSON.parse(String(init.body)) : null}
    calls.push(c)
    return new Response(JSON.stringify({success: true, errors: [], result: handler(c)}), {status: 200, headers: {'Content-Type': 'application/json'}})
  }) as typeof fetch
}
afterEach(() => (globalThis.fetch = realFetch))

test('a new tunnel is remotely managed, and its ingress ends with a catch-all', async () => {
  stub((c) => (c.method === 'POST' ? {id: 't1', name: 'deployer-home-12345678', status: 'inactive'} : null))
  const t = await cloudflareWrite.createTunnel('tok', 'acct', 'deployer-home-12345678')
  assert.equal(t.id, 't1')
  assert.deepEqual(calls[0], {method: 'POST', path: '/accounts/acct/cfd_tunnel', body: {name: 'deployer-home-12345678', config_src: 'cloudflare'}})
  await cloudflareWrite.setTunnelIngress('tok', 'acct', 't1', [{hostname: 'shop.example.com', service: 'http://127.0.0.1:8090'}, {service: 'http_status:404'}])
  assert.equal(calls[1]!.method, 'PUT')
  assert.equal(calls[1]!.path, '/accounts/acct/cfd_tunnel/t1/configurations')
  assert.deepEqual(calls[1]!.body, {config: {ingress: [{hostname: 'shop.example.com', service: 'http://127.0.0.1:8090'}, {service: 'http_status:404'}]}})
})

test('finding a tunnel by name only matches that exact name', async () => {
  stub(() => [{id: 't2', name: 'deployer-home-12345678-old', status: 'down'}])
  assert.equal(await cloudflare.findTunnel('tok', 'acct', 'deployer-home-12345678'), null)
  assert.match(calls[0]!.path, /^\/accounts\/acct\/cfd_tunnel\?is_deleted=false&name=deployer-home-12345678$/)
})

test('the agent command accepts a real cloudflared release and refuses other URLs', () => {
  const ok = {
    version: '2026.12.2',
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64',
    sha256: 'a'.repeat(64),
    token: 'eyJhIjoiYWJjIiwidCI6IjEyMyJ9eyJhIjoiYWJj',
  }
  assert.ok(ApplyCloudflared.safeParse(ok).success)
  assert.ok(ApplyCloudflared.safeParse({...ok, token: null}).success)
  assert.ok(!ApplyCloudflared.safeParse({...ok, url: 'https://example.com/cloudflared-linux-amd64'}).success)
  assert.ok(!ApplyCloudflared.safeParse({...ok, token: 'abc def ghi jkl mno pqr'}).success)
})

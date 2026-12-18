import {test, afterEach} from 'node:test'
import assert from 'node:assert/strict'
import {cloudflareDns, DnsPermissionError} from './dnsProviders.ts'

// A stand-in for Cloudflare's API: one zone (example.com) and whatever records the test puts in.
type Call = {method: string; path: string; body: unknown}
const realFetch = globalThis.fetch
let calls: Call[] = []

function stub(handler: (c: Call) => {status?: number; body: unknown}) {
  calls = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const c: Call = {method: init?.method ?? 'GET', path: url.pathname.replace('/client/v4', '') + url.search, body: init?.body ? JSON.parse(String(init.body)) : null}
    calls.push(c)
    const {status = 200, body} = handler(c)
    return new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
  }) as typeof fetch
}
afterEach(() => (globalThis.fetch = realFetch))

const ok = (result: unknown, info?: object) => ({body: {success: true, errors: [], result, ...(info ? {result_info: info} : {})}})
const zone = (c: Call) => (c.path.startsWith('/zones?name=') ? ok([{id: 'z1', name: 'example.com', status: 'active', account: {id: 'a', name: 'a'}}]) : null)

test('records come back with names relative to the zone', async () => {
  stub(
    (c) =>
      zone(c) ??
      ok(
        [
          {id: 'r1', type: 'A', name: 'example.com', content: '203.0.113.5', ttl: 1, proxied: false},
          {id: 'r2', type: 'CNAME', name: 'app.example.com', content: 'abc.cfargotunnel.com', ttl: 1, proxied: true},
        ],
        {page: 1, per_page: 500, total_pages: 1, count: 2, total_count: 2},
      ),
  )
  const dns = cloudflareDns('Test', 'token-a')
  const rs = await dns.records('example.com')
  assert.deepEqual(
    rs.map((r) => [r.id, r.type, r.name, r.data, r.proxied]),
    [
      ['r1', 'A', '@', '203.0.113.5', false],
      ['r2', 'CNAME', 'app', 'abc.cfargotunnel.com', true],
    ],
  )
  assert.ok(calls.some((c) => c.path.startsWith('/zones/z1/dns_records')))
})

test('a new A record is DNS only, with a full name and a TTL Cloudflare accepts', async () => {
  stub((c) => zone(c) ?? ok({id: 'r9', type: 'A', name: 'api.example.com', content: '203.0.113.5', ttl: 300, proxied: false}))
  const dns = cloudflareDns('Test', 'token-b')
  const r = await dns.create('example.com', {type: 'A', name: 'api', data: '203.0.113.5', ttl: 300})
  const post = calls.find((c) => c.method === 'POST')!
  assert.equal(post.path, '/zones/z1/dns_records')
  assert.deepEqual(
    {...(post.body as object), comment: undefined},
    {type: 'A', name: 'api.example.com', content: '203.0.113.5', proxied: false, ttl: 300, comment: undefined},
  )
  assert.equal(r.name, 'api')
})

test('a proxied record gets the automatic TTL, and short TTLs are raised to 60 s', async () => {
  stub((c) => zone(c) ?? ok({id: 'r', type: 'CNAME', name: 'example.com', content: 'x', ttl: 1, proxied: true}))
  const dns = cloudflareDns('Test', 'token-c')
  await dns.create('example.com', {type: 'CNAME', name: '@', data: 'x.cfargotunnel.com', ttl: 300, proxied: true})
  await dns.create('example.com', {type: 'A', name: 'low', data: '203.0.113.5', ttl: 30})
  const [a, b] = calls.filter((c) => c.method === 'POST').map((c) => c.body as {name: string; ttl: number})
  assert.deepEqual([a!.name, a!.ttl], ['example.com', 1])
  assert.equal(b!.ttl, 60)
})

test('a token without DNS permission fails with what to do', async () => {
  stub((c) => zone(c) ?? {status: 403, body: {success: false, errors: [{code: 10000, message: 'Authentication error'}], result: null}})
  const dns = cloudflareDns('Home', 'token-d')
  await assert.rejects(dns.remove('example.com', 'r1'), (e: Error) => e instanceof DnsPermissionError && /Zone → DNS → Edit/.test(e.message))
})

test("a domain the token can't see says so", async () => {
  stub(() => ok([]))
  const dns = cloudflareDns('Home', 'token-e')
  await assert.rejects(dns.records('other.com'), /isn't a zone this Cloudflare token can see/)
})

test('a subdomain such as apps.example.com uses the zone above it and only sees records under it', async () => {
  stub((c) => {
    if (c.path.startsWith('/zones?name=')) {
      const name = new URLSearchParams(c.path.split('?')[1]).get('name')
      return ok(name === 'example.com' ? [{id: 'z1', name: 'example.com', status: 'active', account: {id: 'a', name: 'a'}}] : [])
    }
    if (c.method === 'POST') return ok({id: 'r9', type: 'A', name: 'web.shop.apps.example.com', content: '203.0.113.5', ttl: 300, proxied: false})
    return ok(
      [
        {id: 'r1', type: 'A', name: 'example.com', content: '203.0.113.1', ttl: 1, proxied: true},
        {id: 'r2', type: 'A', name: 'www.example.com', content: '203.0.113.1', ttl: 1, proxied: true},
        {id: 'r3', type: 'A', name: 'web.shop.apps.example.com', content: '203.0.113.5', ttl: 300, proxied: false},
        {id: 'r4', type: 'A', name: 'notapps.example.com', content: '203.0.113.6', ttl: 300, proxied: false},
      ],
      {page: 1, per_page: 500, total_pages: 1, count: 4, total_count: 4},
    )
  })
  const dns = cloudflareDns('Test', 'token-f')
  const rs = await dns.records('apps.example.com')
  assert.deepEqual(rs.map((r) => [r.id, r.name]), [['r3', 'web.shop']])
  const r = await dns.create('apps.example.com', {type: 'A', name: 'web.shop', data: '203.0.113.5', ttl: 300})
  const post = calls.find((c) => c.method === 'POST')!
  assert.equal(post.path, '/zones/z1/dns_records')
  assert.equal((post.body as {name: string}).name, 'web.shop.apps.example.com')
  assert.equal(r.name, 'web.shop')
})

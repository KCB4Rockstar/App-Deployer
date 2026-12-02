import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {NginxSite, Pm2Process} from '@vec/shared'
import {discover, portOf} from './discovery.ts'

const site = (names: string[], extra: Partial<NginxSite> = {}): NginxSite => ({
  file: `/etc/nginx/sites-enabled/${names[0]}`,
  serverNames: names,
  listen: ['443 ssl'],
  ssl: true,
  root: null,
  proxyPass: null,
  ...extra,
})
const proc = (name: string, port: number | null, status = 'online'): Pm2Process => ({
  name,
  pmId: 0,
  status,
  cwd: null,
  script: null,
  nodeVersion: '16.19.1',
  restarts: 0,
  uptimeSeconds: 100,
  memoryBytes: 1,
  cpuPercent: 0,
  port,
  user: null,
})
const components = [
  {key: 'backend', defaultPrefix: 'api'},
  {key: 'admin', defaultPrefix: 'admin'},
]

test('portOf reads the upstream port', () => {
  assert.equal(portOf('http://localhost:3005'), 3005)
  assert.equal(portOf('http://127.0.0.1:3005/'), 3005)
  assert.equal(portOf(null), null)
})

test('joins DNS, nginx and pm2 into clients and flags mismatches', () => {
  const r = discover(
    'varion.one',
    [
      {type: 'A', name: 'api.nssc', data: '10.0.0.1'},
      {type: 'A', name: 'admin.nssc', data: '10.0.0.1'},
      {type: 'A', name: 'api.ep1', data: '10.0.0.1'},
      {type: 'A', name: 'api.ghost', data: '10.9.9.9'},
      {type: 'CNAME', name: 'admin.ep1', data: 'admin.nssc.varion.one.'},
      {type: 'A', name: '@', data: '1.2.3.4'},
      {type: 'TXT', name: '@', data: 'v=spf1'},
    ],
    [
      {
        id: 's1',
        name: 'Realm 1',
        publicIp: '10.0.0.1',
        nginx: [
          site(['api.nssc.varion.one'], {proxyPass: 'http://localhost:3001'}),
          site(['admin.nssc.varion.one'], {root: '/var/www/nssc-admin'}),
          site(['api.ep1.varion.one'], {proxyPass: 'http://localhost:3002'}),
          site(['old.example.com'], {proxyPass: 'http://localhost:3009'}),
        ],
        pm2: [proc('nssc-backend', 3001), proc('ep1-backend', 3002, 'errored'), proc('orphan', 3010)],
      },
    ],
    components,
  )

  assert.deepEqual(r.clients.map((c) => c.codename), ['ep1', 'ghost', 'nssc'])
  const nssc = r.clients.find((c) => c.codename === 'nssc')!
  assert.deepEqual(nssc.hostnames.map((h) => [h.prefix, h.componentKey, h.issues.length]), [
    ['admin', 'admin', 0],
    ['api', 'backend', 0],
  ])
  assert.equal(nssc.hostnames.find((h) => h.prefix === 'api')!.pm2?.name, 'nssc-backend')

  const ep1 = r.clients.find((c) => c.codename === 'ep1')!
  assert.match(ep1.hostnames.find((h) => h.prefix === 'api')!.issues.join(), /errored/)
  // CNAME resolves through admin.nssc to the server, but this server has no nginx site for admin.ep1.
  assert.match(ep1.hostnames.find((h) => h.prefix === 'admin')!.issues.join(), /no nginx site/)

  assert.match(r.clients.find((c) => c.codename === 'ghost')!.hostnames[0]!.issues.join(), /isn't a registered server/)
  assert.deepEqual(r.nginxWithoutDns.map((x) => x.hostname), ['old.example.com'])
  assert.deepEqual(r.pm2WithoutSite.map((x) => x.name), ['orphan'])
  assert.equal(r.otherRecords.length, 1) // the apex A record; TXT records are ignored
})

test('servers without inventory are reported, not guessed', () => {
  const r = discover(
    'varion.one',
    [{type: 'A', name: 'api.nssc', data: '10.0.0.1'}],
    [{id: 's1', name: 'Realm 1', publicIp: '10.0.0.1', nginx: null, pm2: null}],
    components,
  )
  assert.match(r.clients[0]!.hostnames[0]!.issues.join(), /no inventory/)
})

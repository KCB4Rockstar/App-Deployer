import {test} from 'node:test'
import assert from 'node:assert/strict'
import {declaredSettings, isRequired, keyFromRepo, manifestComponents, parseManifest, withUrls} from './manifest.ts'

const ok = (text: string) => {
  const r = parseManifest(text)
  assert.equal(r.error, null)
  return r.manifest!
}

test('a minimal manifest gets its defaults', () => {
  const m = ok(JSON.stringify({components: [{port: 8080}]}))
  const [c] = manifestComponents(m, 'KCB4Rockstar/My_App', 'my-app')
  assert.deepEqual(
    {key: c!.key, kind: c!.kind, image: c!.image, port: c!.port, prefix: c!.defaultPrefix, required: c!.required, db: c!.needsDatabase},
    {key: 'my-app', kind: 'service', image: 'ghcr.io/kcb4rockstar/my_app', port: 8080, prefix: 'web', required: true, db: false},
  )
})

test('manifests that would deploy wrongly are refused with a reason', () => {
  for (const [text, says] of [
    ['{', 'valid JSON'],
    [JSON.stringify({components: []}), 'components'],
    [JSON.stringify({components: [{kind: 'service'}]}), 'port'],
    [JSON.stringify({components: [{port: 80, migrate: ['npm', 'run', 'migrate']}]}), 'database: true'],
    [JSON.stringify({components: [{port: 80, image: 'docker.io/x/y'}]}), 'ghcr.io'],
    [JSON.stringify({components: [{port: 80}], settings: [{key: 'DATABASE_URL'}]}), 'set by the dashboard'],
    [JSON.stringify({components: [{port: 80}], settings: [{key: 'A'}, {key: 'A'}]}), 'twice'],
    [JSON.stringify({components: [{port: 80, volumes: ['/']}]}), 'volumes'],
  ] as const) {
    const r = parseManifest(text)
    assert.ok(r.error?.includes(says), `${text}: ${r.error}`)
  }
  assert.throws(() => manifestComponents(ok(JSON.stringify({components: [{key: 'a1', port: 1}, {key: 'a1', kind: 'worker'}]})), 'o/r', 'r'), /two components/)
})

test('repo names become app keys', () => {
  assert.equal(keyFromRepo('KCB4Rockstar/ttrl-toilets-rental'), 'ttrl-toilets-rental')
  assert.equal(keyFromRepo('KCB4Rockstar/N-Tic-Tac-Toe-Firebase-'), 'n-tic-tac-toe-firebas')
  assert.equal(keyFromRepo('o/fellaguy.in-Website'), 'fellaguy-in-website')
  assert.equal(keyFromRepo('o/123'), 'app-x')
})

test('declared settings: given values win, secrets are generated, defaults filled', () => {
  const m = ok(JSON.stringify({components: [{port: 1}], settings: [{key: 'JWT', generate: true}, {key: 'URL', value: '{{url}}'}, {key: 'SMTP'}, {key: 'GIVEN', generate: true}]}))
  const s = declaredSettings(m, [{key: 'GIVEN', value: 'mine'}], () => 'random')
  assert.deepEqual(s, [{key: 'GIVEN', value: 'mine'}, {key: 'JWT', value: 'random'}, {key: 'URL', value: '{{url}}'}])
  assert.deepEqual(m.settings.map(isRequired), [false, false, true, false])
})

test('{{url}} is the first service with a hostname, {{url:key}} that component', () => {
  const d = {
    components: [
      {component: {key: 'worker', sort: 1}, link: {hostnames: []}},
      {component: {key: 'api', sort: 3}, link: {hostnames: ['shop-api.fellaguy.in']}},
      {component: {key: 'web', sort: 2}, link: {hostnames: ['shop.fellaguy.in']}},
    ],
  }
  assert.deepEqual(withUrls(d, {A: '{{url}}/login', B: '{{url:api}}', C: '{{url:nope}}', D: '{{internal:api}}'}), {
    A: 'https://shop.fellaguy.in/login',
    B: 'https://shop-api.fellaguy.in',
    C: '{{url:nope}}',
    D: '{{internal:api}}',
  })
})

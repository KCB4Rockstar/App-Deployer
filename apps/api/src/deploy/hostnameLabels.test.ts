import {test} from 'node:test'
import assert from 'node:assert/strict'
import {APEX, LABEL, appLabels, inZone, isMainName, labelHosts, recordTarget, relativeName} from './hostnameLabels.ts'

const web = {id: 'w', kind: 'service', defaultPrefix: 'web'}
const api = {id: 'a', kind: 'service', defaultPrefix: 'api'}
const worker = {id: 'k', kind: 'worker', defaultPrefix: 'jobs'}

test('the first web component gets the main name, the others <main>-<prefix>, workers none', () => {
  assert.deepEqual([...appLabels('shop', [worker, web, api])], [['k', null], ['w', 'shop'], ['a', 'shop-api']])
})

test('a component added to a deployment that already has a web address gets a suffix', () => {
  assert.deepEqual([...appLabels('shop', [api], true)], [['a', 'shop-api']])
  assert.deepEqual([...appLabels('shop', [api], false)], [['a', 'shop']])
})

test('main names are single DNS labels', () => {
  for (const ok of ['shop', 'my-shop', 'a1', 'x']) assert.ok(LABEL.test(ok), ok)
  for (const bad of ['', '-shop', 'shop-', 'my.shop', 'Shop', 'a_b', 'x'.repeat(64)]) assert.ok(!LABEL.test(bad), bad)
})

test('the zone itself as the main name: the zone and www, the others <prefix>', () => {
  assert.deepEqual([...appLabels(APEX, [web, api])], [['w', APEX], ['a', 'api']])
  assert.deepEqual(labelHosts(APEX, 'fellaguy.in'), ['fellaguy.in', 'www.fellaguy.in'])
  assert.deepEqual(labelHosts('shop', 'fellaguy.in'), ['shop.fellaguy.in'])
  assert.ok(isMainName(APEX) && isMainName('shop') && !isMainName('@@') && !isMainName(''))
})

test('names relative to the zone, and what records point at', () => {
  assert.equal(relativeName('fellaguy.in', 'fellaguy.in'), '@')
  assert.equal(relativeName('www.fellaguy.in', 'fellaguy.in'), 'www')
  assert.ok(inZone('fellaguy.in', 'fellaguy.in') && inZone('a.fellaguy.in', 'fellaguy.in') && !inZone('xfellaguy.in', 'fellaguy.in'))
  assert.equal(recordTarget({type: 'SRV', data: '0 30000 jar.fellaguy.in'}), 'jar.fellaguy.in')
  assert.equal(recordTarget({type: 'MX', data: '10 Mail.Example.com.'}), 'mail.example.com')
  assert.equal(recordTarget({type: 'A', data: '1.2.3.4'}), null)
})

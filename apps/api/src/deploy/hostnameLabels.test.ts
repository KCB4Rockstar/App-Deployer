import {test} from 'node:test'
import assert from 'node:assert/strict'
import {LABEL, appLabels} from './hostnameLabels.ts'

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

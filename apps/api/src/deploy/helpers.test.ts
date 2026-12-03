import {test} from 'node:test'
import assert from 'node:assert/strict'
import {defaultWave, isCloudflare, lastDue, nextDue} from './helpers.ts'

test('nightly due times', () => {
  const now = new Date('2026-12-03T08:30:00Z')
  assert.equal(lastDue(now, 6).toISOString(), '2026-12-03T06:00:00.000Z')
  assert.equal(lastDue(now, 9).toISOString(), '2026-12-02T09:00:00.000Z')
  assert.equal(nextDue(now, 6).toISOString(), '2026-12-04T06:00:00.000Z')
  assert.equal(nextDue(now, 9).toISOString(), '2026-12-03T09:00:00.000Z')
})

test('cloudflare proxy addresses', () => {
  assert.ok(isCloudflare('104.21.30.100'))
  assert.ok(isCloudflare('172.67.172.187'))
  assert.ok(!isCloudflare('138.197.9.201'))
})

test('default waves put test clients first', () => {
  assert.equal(defaultWave('testdemo'), 1)
  assert.equal(defaultWave('pilot'), 1)
  assert.equal(defaultWave('tyvm'), 2)
})

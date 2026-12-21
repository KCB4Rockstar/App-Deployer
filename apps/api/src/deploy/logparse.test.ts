import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parseErrorLog} from './logparse.ts'

test('a crash keeps its lead-in and is marked as a crash', () => {
  const log = [
    '/app/app.js:40',
    '  throw reason',
    '  ^',
    '',
    'TypeError: Cannot read properties of undefined (reading \'id\')',
    '    at Object.<anonymous> (/app/routes/x.js:12:5)',
    '',
    'Node.js v18.20.4',
    '',
  ].join('\n')
  const [e, ...rest] = parseErrorLog(log, 'pm2')
  assert.equal(rest.length, 0)
  assert.equal(e!.kind, 'crash')
  assert.match(e!.title, /^Crashed: TypeError/)
  assert.match(e!.detail, /throw reason/)
})

test('a Sequelize error with its printed object is one database error', () => {
  const log = [
    '2024-05-01T10:00:00: SequelizeDatabaseError: relation "items" does not exist',
    '    at Query.formatError (/app/node_modules/sequelize/lib/dialects/postgres/query.js:386:16)',
    '    at async Item.findAll {',
    "  name: 'SequelizeDatabaseError',",
    '  parent: error: relation "items" does not exist',
    "  sql: 'SELECT * FROM \"items\"'",
    '}',
    '2024-05-01T10:00:05: Error: second one',
    '    at x (/app/a.js:1:1)',
  ].join('\n')
  const out = parseErrorLog(log, 'pm2')
  assert.equal(out.length, 2)
  assert.equal(out[0]!.kind, 'db_error')
  assert.equal(out[0]!.at?.toISOString().slice(0, 16), new Date('2024-05-01T10:00:00').toISOString().slice(0, 16))
  assert.equal(out[1]!.title, 'Error: second one')
})

test('syntax errors, docker timestamps, and noise', () => {
  const log = [
    '2024-05-01T10:00:00.123456789Z /app/x.js:5',
    '2024-05-01T10:00:00.123456789Z   foo bar',
    '2024-05-01T10:00:00.123456789Z       ^^^',
    '2024-05-01T10:00:00.123456789Z ',
    '2024-05-01T10:00:00.223456789Z SyntaxError: Unexpected identifier',
    '2024-05-01T10:00:00.223456789Z     at internalCompileFunction (node:internal/vm:76:18)',
    '2024-05-01T10:00:01.000000000Z (node:1) [DEP0005] DeprecationWarning: Buffer() is deprecated',
  ].join('\n')
  const out = parseErrorLog(log, 'docker')
  assert.equal(out.length, 1)
  assert.equal(out[0]!.kind, 'syntax')
  assert.equal(out[0]!.at?.toISOString(), '2024-05-01T10:00:00.123Z')
  assert.match(out[0]!.detail, /foo bar/)
})

test('repeats of one error share a fingerprint', () => {
  const out = parseErrorLog('Error: user 12 not found\nError: user 345 not found\n', 'pm2')
  assert.equal(out.length, 2)
  assert.equal(out[0]!.fingerprint, out[1]!.fingerprint)
})

test('routine lines of structured and plain logs are not errors', () => {
  const log = [
    '{"level":"info","ts":1797865026.08,"msg":"using config from file","file":"/etc/caddy/Caddyfile"}',
    '{"level":"warn","ts":1797865026.08,"logger":"http","msg":"HTTP/2 skipped because it requires TLS","addr":":3108"}',
    '{"level":30,"time":1,"msg":"server listening"}',
    '2026-12-20T05:20:38.042Z WARN [Better Auth]: User not found',
    'INFO starting up',
    '(node:1) [FSTDEP022] FastifyWarning: The router options for maxParamLength property access is deprecated.',
    '{"level":"error","ts":1797865027.1,"logger":"http.handlers.reverse_proxy","msg":"aborting with incomplete response","error":"context canceled"}',
    '{"level":50,"time":2,"msg":"payment failed","err":{"message":"card declined","stack":"Error: card declined"}}',
  ].join('\n')
  const out = parseErrorLog(log, 'pm2')
  assert.deepEqual(
    out.map((e) => e.title),
    ['aborting with incomplete response: context canceled', 'payment failed: card declined'],
  )
  assert.match(out[0]!.detail, /reverse_proxy/)
})

test('a JSON line without a level is kept as it is', () => {
  const out = parseErrorLog('{"oops":true,"why":"no level"}\n\nTypeError: WARN is not defined\n', 'pm2')
  assert.equal(out.length, 2)
})

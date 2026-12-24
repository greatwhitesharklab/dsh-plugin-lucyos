/**
 * Regression pins (#494 live-session_search timeout + P1-7): pool hygiene and
 * cancellation —
 * 1. the pool carries a bounded `statement_timeout`, TCP keepalive, and an
 *    `application_name` (observable client-side, no server needed);
 * 2. with a real PG, a statement past `statementTimeoutMs` fails fast and
 *    leaves the pool usable;
 * 3. `queryWithSignal` cancels the in-flight backend via `pg_cancel_backend`
 *    when the signal fires, rejects fast, and leaves the pool usable.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { PgStore } from '../src/pool.js'
import { requirePg, uniqueSchema } from './helpers.js'

test('pool config carries statement_timeout, keepalive, and application_name', () => {
  const store = new PgStore({ host: 'unused', statementTimeoutMs: 1234, poolMax: 2 })
  const options = store.pool.options
  assert.equal(options.statement_timeout, 1234, 'statement_timeout must be set server-side (#494)')
  assert.equal(options.keepAlive, true, 'TCP keepalive detects half-open sockets (#494)')
  assert.equal(typeof options.keepAliveInitialDelayMillis, 'number')
  assert.equal(options.application_name, 'dsh-pgsp')
  const named = new PgStore({ host: 'unused', statementTimeoutMs: 1, poolMax: 2, applicationName: 'lucy-probe' })
  assert.equal(named.pool.options.application_name, 'lucy-probe')
  // No connection was made; close the client-side pools.
  named.pool.end()
  store.pool.end()
})

test('a query past statementTimeoutMs fails fast and leaves the pool usable', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const store = new PgStore({ connectionString: connection, schema: uniqueSchema(), statementTimeoutMs: 250, poolMax: 2 })
  try {
    const started = Date.now()
    const error = await store.query('SELECT pg_sleep(5)').then(() => null, (e) => e)
    assert.ok(error, 'the over-budget statement must fail')
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2_000, `statement timeout must be fast, took ${elapsed}ms`)
    assert.match(error.message, /statement timeout|canceling statement/i)
    // The pool slot was freed: follow-up work succeeds.
    const followUp = await store.query('SELECT 1 AS ok')
    assert.equal(followUp.rows[0].ok, 1)
  } finally {
    await store.end().catch(() => {})
  }
})

test('queryWithSignal cancels the in-flight backend and frees the slot', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const store = new PgStore({ connectionString: connection, schema: uniqueSchema(), statementTimeoutMs: 15_000, poolMax: 2 })
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('caller gave up')), 120)
    const started = Date.now()
    const error = await store.queryWithSignal('SELECT pg_sleep(5)', [], controller.signal)
      .then(() => null, (e) => e)
    assert.ok(error, 'the aborted query must reject')
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2_000, `cancellation must be fast, took ${elapsed}ms`)
    assert.match(error.message, /cancel/i)
    // The cancelled backend is gone and the pool is usable (with poolMax 2 a
    // leaked slot would surface here).
    const second = new AbortController()
    const ok = await store.queryWithSignal('SELECT 2 AS ok', [], second.signal)
    assert.equal(ok.rows[0].ok, 2)
    // An already-aborted signal rejects without touching the server.
    const preAborted = new AbortController()
    preAborted.abort()
    const early = await store.queryWithSignal('SELECT 1', [], preAborted.signal).then(() => null, (e) => e)
    assert.ok(early)
  } finally {
    await store.end().catch(() => {})
  }
})

test('queryWithSignal without a signal behaves like query', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const store = new PgStore({ connectionString: connection, schema: uniqueSchema(), statementTimeoutMs: 15_000, poolMax: 2 })
  try {
    const result = await store.queryWithSignal('SELECT 3 AS ok', [])
    assert.equal(result.rows[0].ok, 3)
  } finally {
    await store.end().catch(() => {})
  }
})

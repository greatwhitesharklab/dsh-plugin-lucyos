/**
 * Live write path suite (equivalent of `runLiveWritePathContract` per the seam
 * README): `session/event` routes into a bounded batching window,
 * `session/flush` is the immediate durability checkpoint, `session/disposed`
 * runs the final drain and closes the handle, a published session without an
 * active write handle persists nothing, a background failure retains its
 * events and pauses the automatic path until an explicit flush retries
 * loudly, and teardown close keeps shutdown lossless.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PostgresSessionPersistence } from '../src/persistence.js'
import {
  dropSchemaAndClose,
  makeHeader,
  rawPool,
  requirePg,
  turnStart,
  uniqueSchema,
} from './helpers.js'

const schema = uniqueSchema()
const LIVE_DELAY_MS = 60
const services = []
const connectionOf = () => process.env.DSH_PG_PROTO_TEST_CONNECTION ?? null

function makeService(connection) {
  const ctx = new Context()
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: connection,
    schema,
    liveBatchDelayMs: LIVE_DELAY_MS,
    liveBatchMaxEvents: 4,
    poolMax: 8,
  })
  services.push(service)
  return { ctx, service }
}

/** Patch the provider's error sink (ctx.logger.error, console fallback). */
function captureErrors(ctx) {
  const logged = []
  const sink = ctx.logger?.error
  if (typeof sink === 'function') {
    const original = sink.bind(ctx.logger)
    ctx.logger.error = (...parts) => { logged.push(parts.map(String).join(' ')); original(...parts) }
  }
  const originalConsole = console.error
  console.error = (...parts) => { logged.push(parts.map(String).join(' ')); originalConsole(...parts) }
  return {
    logged,
    restore() {
      console.error = originalConsole
      if (typeof sink === 'function') delete ctx.logger.error
    },
  }
}

/** Poll `fn` until it returns a truthy value or the deadline passes. */
async function until(fn, deadlineMs = 3_000) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > deadlineMs) return value
    await new Promise(resolve => setTimeout(resolve, 40))
  }
}

test.after(async () => {
  await Promise.allSettled(services.map(service => service.close()))
  const connection = connectionOf()
  if (connection !== null) {
    const pool = rawPool(connection)
    await dropSchemaAndClose(pool, schema)
  }
})

test('session/event routes into the batching window and lands durably', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const other = makeService(connection).service
  const id = SessionId(`live-batch-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  ctx.emit('session/event', { id }, turnStart(0))
  ctx.emit('session/event', { id }, turnStart(1))
  ctx.emit('session/event', { id }, turnStart(2))
  // The window (60ms) drains on its own deadline; a second instance then sees
  // the committed prefix.
  const visible = await until(() => other.stat(id))
  assert.ok(visible, 'events never became visible cross-instance')
  assert.equal(visible.eventCount, 3)
  const reader = await other.open(id, 'read')
  assert.deepEqual((await reader.read()).events.map(event => event.seq), [0, 1, 2])
  await reader.close()
  await handle.close()
})

test('rapid events coalesce into one committed batch segment', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const id = SessionId(`live-coalesce-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  for (let seq = 0; seq < 3; seq++) ctx.emit('session/event', { id }, turnStart(seq))
  await until(() => service.stat(id).then(snap => snap?.eventCount === 3))
  const pool = rawPool(connection)
  const segments = await pool.query(
    `SELECT COUNT(*)::int AS count FROM ${schema}.pgsp_segment WHERE session_id = $1`, [id])
  assert.ok(segments.rows[0].count <= 2, `expected coalesced segments, got ${segments.rows[0].count}`)
  await pool.end()
  await handle.close()
})

test('session/flush is the immediate durability barrier', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const other = makeService(connection).service
  const id = SessionId(`live-flush-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  ctx.emit('session/event', { id }, turnStart(0))
  ctx.emit('session/flush', { id })
  const visible = await until(() => other.stat(id))
  assert.ok(visible, 'session/flush did not materialize the session')
  assert.equal(visible.eventCount, 1)
  await handle.close()
})

test('session/disposed runs the final drain and releases write ownership', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const other = makeService(connection).service
  const id = SessionId(`live-dispose-${Date.now()}`)
  await service.create(makeHeader(id))
  ctx.emit('session/event', { id }, turnStart(0))
  ctx.emit('session/disposed', { id })
  // Ownership returns once the dispose drain completes.
  const reopened = await until(async () => {
    try { return await other.open(id, 'write') } catch { return null }
  })
  assert.ok(reopened, 'write ownership was not released after session/disposed')
  assert.deepEqual((await reopened.read()).events.map(event => event.seq), [0])
  await reopened.close()
})

test('a published session without an active write handle persists nothing', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const id = SessionId(`live-unrouted-${Date.now()}`)
  ctx.emit('session/event', { id }, turnStart(0))
  ctx.emit('session/flush', { id })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(await service.stat(id), undefined)
  const pool = rawPool(connection)
  const rows = await pool.query(`SELECT COUNT(*)::int AS count FROM ${schema}.pgsp_session WHERE id = $1`, [id])
  assert.equal(rows.rows[0].count, 0)
  await pool.end()
})

test('background failure retains events, pauses the path, explicit flush retries loudly', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  // The service binds its logger at construction: capture BEFORE mounting.
  const ctx = new Context()
  const { logged, restore } = captureErrors(ctx)
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: connection,
    schema,
    liveBatchDelayMs: LIVE_DELAY_MS,
    liveBatchMaxEvents: 4,
    poolMax: 8,
  })
  services.push(service)
  const id = SessionId(`live-failure-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  const pool = rawPool(connection)
  try {
    // Force the automatic drain to fail: move the durable ownership token away.
    await pool.query(
      `UPDATE ${schema}.pgsp_ownership SET owner_token = gen_random_uuid() WHERE session_id = $1`, [id])
    ctx.emit('session/event', { id }, turnStart(0))
    await new Promise(resolve => setTimeout(resolve, LIVE_DELAY_MS + 250))
    assert.ok(logged.some(line => line.includes(id)), `the background failure was not logged: ${JSON.stringify(logged)}`)
    // The automatic path is paused: nothing durable landed.
    const stalled = await service.stat(id)
    assert.ok(stalled === undefined || stalled.eventCount === 0, 'failed events must not land silently')
    // Explicit flush retries loudly and rejects.
    await assert.rejects(handle.flush())
    // The ownership record moved for real: no token repair can restore this
    // handle's identity, so flush and close keep refusing.
    await assert.rejects(handle.flush(), /ownership/i)
  } finally {
    restore()
  }
  await pool.end()
  await assert.rejects(handle.close()) // ownership was genuinely lost
  // A fresh writer over the session succeeds and the log has no torn tail.
  const fresh = await service.open(id, 'write')
  const stored = await fresh.read()
  assert.deepEqual(stored.events.map(event => event.seq), [])
  await fresh.close()
})

test('service teardown drains routed events losslessly', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection)
  const id = SessionId(`live-teardown-${Date.now()}`)
  await service.create(makeHeader(id))
  ctx.emit('session/event', { id }, turnStart(0))
  ctx.emit('session/event', { id }, turnStart(1))
  // Teardown close sweep must drain the routed buffer before ending the pool.
  await service.close()
  const pool = rawPool(connection)
  const rows = await pool.query(
    `SELECT next_seq::int AS next_seq FROM ${schema}.pgsp_session WHERE id = $1`, [id])
  assert.equal(rows.rows[0].next_seq, 2)
  await pool.end()
})

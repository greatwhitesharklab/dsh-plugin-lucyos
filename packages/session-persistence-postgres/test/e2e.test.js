/**
 * End-to-end: mount the provider through its plugin entry (`apply`), drive a
 * fake published session through the full live lifecycle, verify durability
 * from a second instance (simulating another process / a restart), confirm
 * cross-instance fork copying, cross-process single-writer exclusion, and the
 * clarity of connection and configuration failures.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, PostgresSessionPersistence } from '../src/index.js'
import {
  assertKind,
  dropSchemaAndClose,
  endSeed,
  makeHeader,
  rawPool,
  requirePg,
  run,
  turnStart,
  turnEnd,
  uniqueSchema,
} from './helpers.js'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'

const schema = uniqueSchema()
const services = []
const connectionOf = () => process.env.DSH_PG_PROTO_TEST_CONNECTION ?? null

async function mount() {
  const connection = connectionOf()
  const ctx = new Context()
  await apply(ctx, { connectionString: connection, schema, liveBatchDelayMs: 40, liveBatchMaxEvents: 8, poolMax: 8 })
  const service = ctx.sessionPersistence
  assert.ok(service instanceof PostgresSessionPersistence, 'apply did not register ctx.sessionPersistence')
  services.push(service)
  return { service, ctx }
}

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
  // Production teardown runs through the harness's plugin-fiber disposal of
  // the registered effect; a bare test context has no lifecycle, so tests
  // drive the same service.close() path directly.
  await Promise.allSettled(services.map(service => service.close()))
  const connection = connectionOf()
  if (connection !== null) {
    const pool = rawPool(connection)
    await dropSchemaAndClose(pool, schema)
  }
})

test('full live lifecycle through the mounted plugin, durable from a second mount', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: persistence, ctx } = await mount()
  const { service: second } = await mount() // stands in for another process / restart

  const id = SessionId(`e2e-session-${Date.now()}`)
  const header = makeHeader(id)
  const handle = await persistence.create(header)
  assert.equal(handle.id, id)

  // Simulate the agent-loop publication path: seed through the handle, then
  // live routed events with an explicit checkpoint barrier.
  await handle.append([turnStart(0)])
  ctx.emit('session/event', { id }, turnEnd(1, 0))
  ctx.emit('session/event', { id }, turnStart(2, 1))
  ctx.emit('session/flush', { id })
  const durable = await until(async () => {
    const snap = await second.stat(id)
    return snap !== undefined && snap.eventCount === 3 ? snap : null
  })
  assert.ok(durable, 'the flushed session never became durable for a second observer')
  assert.equal(durable.formatStatus, 'current')
  assert.ok(Number(durable.revision) >= 1)

  // Restart-style observer reads the full durable log.
  const resumed = await second.open(id, 'read')
  const slice = await resumed.read()
  assert.deepEqual(slice.events.map(event => event.seq), [0, 1, 2])
  assert.deepEqual(slice.events.map(event => event.type), ['turn/start', 'turn/end', 'turn/start'])
  await resumed.close()

  // Dispose closes the writer; a restart can claim write ownership again.
  ctx.emit('session/disposed', { id })
  const reopened = await until(async () => {
    try { return await second.open(id, 'write') } catch { return null }
  })
  assert.ok(reopened, 'restart could not reclaim write ownership')
  await reopened.close()
})

test('fork copying across instances end to end', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: first } = await mount()
  const { service: second } = await mount()

  const parentId = SessionId(`e2e-fork-parent-${Date.now()}`)
  const childId = SessionId(`e2e-fork-child-${Date.now()}`)
  const parent = await first.create(makeHeader(parentId))
  await parent.append(run(0, 3))
  await parent.flush()

  const child = await second.create(
    makeHeader(childId, { isSeeded: true, origin: 'side', parentSession: parentId }),
    {
      inheritedEventCount: 2,
      parentSource: { sessionId: parentId, endSeq: 2, events: [...run(0, 2), endSeed(2), turnStart(3)] },
    },
  )
  const childSlice = await child.read()
  assert.deepEqual(childSlice.events.map(event => event.seq), [0, 1, 2, 3])
  assert.equal(childSlice.events[2].data.inherited, true)
  // The child is durably materialized: a third mount observes it.
  const { service: third } = await mount()
  const snap = await third.stat(childId)
  assert.equal(snap?.eventCount, 4)
  await child.close()
  await parent.close()
})

test('cross-process single writer: advisory lock locks out the second mount', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: first } = await mount()
  const { service: second } = await mount()
  const id = SessionId(`e2e-single-writer-${Date.now()}`)
  const handle = await first.create(makeHeader(id))
  await handle.flush() // materialize so the second mount can observe the id
  await assert.rejects(
    second.open(id, 'write'),
    error => assertKind(error, SessionAlreadyOwnedError, id),
  )
  // The read path stays open.
  const reader = await second.open(id, 'read')
  assert.deepEqual((await reader.read()).events, [])
  await reader.close()
  await handle.close()
  const nowMine = await second.open(id, 'write')
  await nowMine.close()
})

test('unreachable databases fail with a clear, credential-free message', async (t) => {
  const ctx = new Context()
  await assert.rejects(
    apply(ctx, {
      connectionString: 'postgres://proto:redacted-secret@127.0.0.1:1/nosuchdb',
      schema,
    }),
    (error) => {
      const message = String(error.message)
      assert.ok(message.includes('127.0.0.1:1'), `message should name the target: ${message}`)
      assert.ok(!message.includes('redacted-secret'), 'the message must never leak the password')
      return true
    },
  )
  // The failed mount still registered the service: end its pool.
  await ctx.sessionPersistence.close().catch(() => {})
})

test('configuration refuses injection-shaped schema names and invalid sizing', async (t) => {
  await assert.rejects(
    apply(new Context(), { schema: 'bad"; DROP SCHEMA public CASCADE; --' }),
    /plain Postgres identifier/,
  )
  await assert.rejects(
    apply(new Context(), { poolMax: 1 }),
    /poolMax/,
  )
})

test('multi-turn conversation round-trip with many batches stays contiguous', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: persistence } = await mount()
  const id = SessionId(`e2e-long-${Date.now()}`)
  const handle = await persistence.create(makeHeader(id))
  let seq = 0
  for (let turn = 0; turn < 20; turn++) {
    await handle.append([turnStart(seq++, turn)])
    await handle.append([turnEnd(seq++, turn)])
  }
  await handle.flush()
  const reader = await persistence.open(id, 'read')
  const events = (await reader.read()).events
  assert.equal(events.length, 40)
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: 40 }, (_, index) => index))
  // Segment bookkeeping recorded every committed batch.
  const pool = rawPool(connection)
  const segments = await pool.query(
    `SELECT COUNT(*)::int AS segments, COALESCE(SUM(event_count), 0)::int AS events
     FROM ${schema}.pgsp_segment WHERE session_id = $1`, [id])
  assert.equal(segments.rows[0].events, 40)
  assert.ok(segments.rows[0].segments >= 1)
  assert.ok(segments.rows[0].segments <= 40)
  await pool.end()
  await reader.close()
  await handle.close()
})

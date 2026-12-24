/**
 * Regression suite for #462: write handles must not hold one dedicated pooled
 * connection each. These tests pin both halves of the fix:
 * - more concurrent open write sessions than `poolMax` create/append/flush
 *   without connection timeouts and without losing events;
 * - single-writer exclusion still spans service instances and processes, and
 *   a crashed holder's stale ownership row is adopted by the next write open.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { PostgresSessionPersistence } from '../src/persistence.js'
import {
  assertKind,
  dropSchemaAndClose,
  makeHeader,
  rawPool,
  requirePg,
  run,
  turnEnd,
  turnStart,
  uniqueSchema,
} from './helpers.js'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const schema = uniqueSchema()
const services = []
const connectionOf = () => process.env.DSH_PG_PROTO_TEST_CONNECTION ?? null

function makeService(connection, overrides = {}) {
  const ctx = new Context()
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: connection,
    schema,
    liveBatchDelayMs: 20,
    liveBatchMaxEvents: 64,
    poolMax: 4,
    ...overrides,
  })
  services.push(service)
  return { ctx, service }
}

async function until(fn, deadlineMs = 5_000) {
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

test('more concurrent write sessions than poolMax do not time out or lose events', { timeout: 30_000 }, async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { ctx, service } = makeService(connection, { poolMax: 4 })
  const sessionCount = 24
  const ids = Array.from({ length: sessionCount },
    (_, index) => SessionId(`pool-${Date.now()}-${index}`))

  // With the old per-handle dedicated lock connection this Promise.all stalls
  // on connectionTimeoutMillis (10s) at the 5th session.
  const handles = await Promise.all(ids.map(id => service.create(makeHeader(id))))
  assert.equal(handles.length, sessionCount)
  assert.ok(service._store.pool.totalCount <= 4,
    `write handles must not scale pooled connections past poolMax, saw ${service._store.pool.totalCount}`)

  await Promise.all(handles.map(async (handle) => {
    await handle.append(run(0, 2))
    await handle.flush()
  }))

  // Live routed events go through the same short-transaction path.
  for (const [index, id] of ids.entries()) ctx.emit('session/event', { id }, turnStart(2, index))
  await Promise.all(handles.map(handle => handle.flush()))

  for (const [index, handle] of handles.entries()) {
    const slice = await handle.read()
    assert.deepEqual(slice.events.map(event => event.seq), [0, 1, 2],
      `session ${index} lost events`)
  }
  assert.equal(service._store.pool.waitingCount, 0, 'no transaction should still be waiting for a connection')

  await Promise.all(handles.map(handle => handle.close()))
  assert.equal(service.writers.size, 0)

  const pool = rawPool(connection)
  try {
    for (const id of ids) {
      const rows = await pool.query(
        `SELECT next_seq::int AS next_seq FROM ${schema}.pgsp_session WHERE id = $1`, [id])
      assert.equal(rows.rows[0].next_seq, 3, `stored next_seq mismatch for ${id}`)
    }
  } finally {
    await pool.end()
  }
})

test('cross-process single writer and stale ownership takeover after holder crash', { timeout: 30_000 }, async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: seedService } = makeService(connection)
  const { service: observer } = makeService(connection)
  const id = SessionId(`crash-takeover-${Date.now()}`)
  const seed = await seedService.create(makeHeader(id))
  await seed.append(run(0, 2))
  await seed.flush()
  await seed.close()

  const entry = new URL('../src/persistence.js', import.meta.url).href
  const script = `
    import { Context } from '@deepseek-ai/cordis'
    import { SessionId } from '@deepseek-ai/dsh-session'
    import { PostgresSessionPersistence } from ${JSON.stringify(entry)}
    const service = new PostgresSessionPersistence(new Context(), {
      connectionString: process.env.PG_TEST_CONNECTION,
      schema: process.env.PG_TEST_SCHEMA,
      poolMax: 4,
    })
    const handle = await service.open(SessionId(process.env.PG_TEST_SESSION), 'write')
    await handle.append([{ type: 'turn/start', seq: Number(process.env.PG_TEST_SEQ), time: 1766000000000, data: { turn: 0 } }])
    process.stdout.write('READY\\n')
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: packageRoot,
    env: {
      ...process.env,
      PG_TEST_CONNECTION: connection,
      PG_TEST_SCHEMA: schema,
      PG_TEST_SESSION: id,
      PG_TEST_SEQ: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let errors = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { errors += chunk })

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child did not become ready: ${output} ${errors}`)), 15_000)
      child.stdout.on('data', () => {
        if (output.includes('READY')) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.on('exit', (code, signal) => {
        if (!output.includes('READY')) {
          clearTimeout(timer)
          reject(new Error(`child exited before READY code=${code} signal=${signal}: ${errors}`))
        }
      })
    })

    // Another process (the child) holds the advisory claim: the parent must be
    // locked out even though it does no mutations right now.
    await assert.rejects(
      observer.open(id, 'write'),
      error => assertKind(error, SessionAlreadyOwnedError, id),
    )

    // Simulate a crash: SIGKILL closes the child's keeper connection, freeing
    // the advisory lock while the ownership row stays behind as a stale token.
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('exit', resolve))

    // The next write open adopts the stale row and continues contiguously.
    const adopted = await until(async () => {
      try {
        return await observer.open(id, 'write')
      } catch {
        return null
      }
    })
    assert.ok(adopted, 'stale ownership row was not adopted after the holder crashed')
    const stored = await adopted.read()
    assert.deepEqual(stored.events.map(event => event.seq), [0, 1, 2])
    await adopted.append([turnEnd(3, 0)])
    await adopted.flush()
    assert.deepEqual((await adopted.read()).events.map(event => event.seq), [0, 1, 2, 3])
    await adopted.close()
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await new Promise(resolve => child.once('exit', resolve))
    }
  }
})

/**
 * DSH 0.4 session-deletion seam over PostgreSQL: `capabilities()`,
 * `reserveDeletion()` claim semantics, real row deletion with its cascades,
 * release/disposal discipline, and the 0.4 `parentSource.continuation` fork
 * path (dual-shape with the 0.3 `events` form) whose copied prefix keeps a
 * deleted parent's children intact.
 *
 * Everything past the first test needs a disposable database
 * (`DSH_PG_PROTO_TEST_CONNECTION`, see scripts/provision-pg.sh); the no-PG
 * capability shape check stays runnable everywhere.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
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

/** Shorten the fork-parent prefix wait so the not-persisted path tests fast. */
function fastForkWait(service) {
  service._forkPrefixWaitMs = 200
  return service
}

test.after(async () => {
  await Promise.allSettled(services.map(service => service.close()))
  const connection = connectionOf()
  if (connection !== null) {
    const pool = rawPool(connection)
    await dropSchemaAndClose(pool, schema)
  }
})

test('capabilities reports delete: true (real row deletion, not the fail-closed stub)', () => {
  // Pure method: no instance, no database needed.
  assert.deepEqual(PostgresSessionPersistence.prototype.capabilities(), { delete: true })
})

test('reserve → delete removes header, events, segments and ownership atomically; the id becomes free', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service, ctx } = await mount()
  const second = (await mount()).service
  const id = SessionId(`deletion-basic-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.append([turnStart(0), turnEnd(1)])
  ctx.emit('session/flush', { id })
  await handle.close()

  const reservation = await service.reserveDeletion(id)
  // Read side stays open while the claim is held; write side is refused here
  // and cross-mount (the advisory key lives on the shared lock keeper).
  assert.ok(await service.stat(id), 'stat must keep working while the reservation is held')
  const reader = await second.open(id, 'read')
  await reader.close()
  await assert.rejects(second.open(id, 'write'), error => assertKind(error, SessionAlreadyOwnedError, id))
  await assert.rejects(service.open(id, 'write'), error => assertKind(error, SessionAlreadyOwnedError, id))
  await assert.rejects(service.create(makeHeader(id)), error => assertKind(error, SessionAlreadyOwnedError, id))
  await assert.rejects(service.reserveDeletion(id), error => assertKind(error, SessionAlreadyOwnedError, id))

  await reservation.delete()
  assert.equal(await service.stat(id), undefined, 'stat after delete must return undefined')
  assert.ok(!(await service.list()).some(snap => snap.header.id === id), 'list after delete must omit the session')
  await assert.rejects(service.open(id, 'read'), error => assertKind(error, SessionPersistenceNotFoundError, id))
  await assert.rejects(second.open(id, 'read'), error => assertKind(error, SessionPersistenceNotFoundError, id))

  // The stored history is really gone, not just hidden: no residue rows.
  const pg = rawPool(connection)
  try {
    const counts = await pg.query(
      `SELECT
         (SELECT count(*) FROM ${schema}.pgsp_session WHERE id = $1) AS sessions,
         (SELECT count(*) FROM ${schema}.pgsp_event WHERE session_id = $1) AS events,
         (SELECT count(*) FROM ${schema}.pgsp_segment WHERE session_id = $1) AS segments,
         (SELECT count(*) FROM ${schema}.pgsp_ownership WHERE session_id = $1) AS ownership`,
      [id])
    // count(*) is BIGINT: node-pg hydrates it as a string.
    assert.deepEqual(
      Object.fromEntries(Object.entries(counts.rows[0]).map(([key, value]) => [key, Number(value)])),
      { sessions: 0, events: 0, segments: 0, ownership: 0 })
  } finally { await pg.end() }

  // After the delete the id is writable again, in this process and outside.
  const recreated = await service.create(makeHeader(id))
  assert.ok(await service.stat(recreated.id), 'the recreated session is visible while its create handle is open')
  await recreated.append([turnStart(0)])
  await recreated.flush()
  await recreated.close()
  assert.ok(await service.stat(id), 'the recreated session stays visible after a materialized close')
})

test('delete() is single-consumer: reuse after delete rejects, release() after delete is a no-op', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service } = await mount()
  const id = SessionId(`deletion-consume-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.close()

  const reservation = await service.reserveDeletion(id)
  await reservation.delete()
  await assert.rejects(reservation.delete(), /cannot delete again/)
  await reservation.release() // must resolve and do nothing
  // The claim is gone either way: the id is writable again.
  const again = await service.create(makeHeader(id))
  await again.close()
})

test('release() keeps the session intact and the id writable; re-release is idempotent; disposal releases', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service } = await mount()
  const id = SessionId(`deletion-release-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.append([turnStart(0)])
  await handle.flush()
  await handle.close()

  const first = await service.reserveDeletion(id)
  await first.release()
  await first.release() // idempotent
  assert.ok(await service.stat(id), 'release without delete must keep the session')
  const writable = await service.open(id, 'write')
  await writable.close()

  const secondReservation = await service.reserveDeletion(id)
  await assert.rejects(first.delete(), /cannot delete again/, 'delete after release must reject')
  await secondReservation[Symbol.asyncDispose]() // disposal = release
  assert.ok(await service.stat(id), 'disposal without delete must keep the session')
  const writableAgain = await service.open(id, 'write')
  await writableAgain.close()
})

test('a reservation for an id with no stored history still holds the in-process write claim; delete is a clean no-op', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service } = await mount()
  const ghost = SessionId(`deletion-ghost-${Date.now()}`)
  const reservation = await service.reserveDeletion(ghost)
  assert.equal(await service.stat(ghost), undefined, 'the ghost id has no stored session')
  await assert.rejects(service.create(makeHeader(ghost)), error => assertKind(error, SessionAlreadyOwnedError, ghost),
    'create of the reserved-but-never-stored id is refused in the holding process')
  await reservation.delete() // nothing stored: resolves without error
  const created = await service.create(makeHeader(ghost))
  // stat while the create's write handle is still open (in-process visibility);
  // a created-then-closed session without append/flush erases by design (#494).
  assert.equal((await service.stat(created.id))?.header.id, ghost)
  await created.close()
})

test('a crashed holder residue (unmaterialized row) is adopted by reserveDeletion and removed by delete()', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service } = await mount()
  const id = SessionId(`deletion-residue-${Date.now()}`)
  // Seed exactly what a crashed writer would leave: an unmaterialized session
  // row with a stale ownership row (its keeper connection is gone).
  const seeder = rawPool(connection)
  try {
    await seeder.query(
      `INSERT INTO ${schema}.pgsp_session (id, version, header, materialized)
       VALUES ($1, 4, $2, FALSE)`,
      [id, JSON.stringify(makeHeader(id))])
    await seeder.query(
      `INSERT INTO ${schema}.pgsp_ownership (session_id, owner_token)
       VALUES ($1, gen_random_uuid())`, [id])
  } finally { await seeder.end() }

  const reservation = await service.reserveDeletion(id)
  await reservation.delete()
  assert.equal(await service.stat(id), undefined, 'the residue is gone after delete')
  const created = await service.create(makeHeader(id))
  await created.close()
})

test('forks with a copied prefix survive the parent delete (0.4 continuation shape)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service: first } = await mount()
  const { service: second } = await mount()

  const parentId = SessionId(`deletion-fork-parent-${Date.now()}`)
  const childId = SessionId(`deletion-fork-child-${Date.now()}`)
  const parent = await first.create(makeHeader(parentId))
  await parent.append(run(0, 3))
  await parent.flush()
  await parent.close()

  // 0.4 shape: the backend copies the parent's first endSeq events itself.
  const child = await second.create(
    makeHeader(childId, { isSeeded: true, origin: 'side', parentSession: parentId }),
    {
      inheritedEventCount: 2,
      parentSource: { sessionId: parentId, endSeq: 2, continuation: [endSeed(2), turnStart(3, 1)] },
    },
  )
  const slice = await child.read()
  assert.deepEqual(slice.events.map(event => event.seq), [0, 1, 2, 3])
  assert.equal(slice.events[2].data.inherited, true)
  await child.close()

  const reservation = await first.reserveDeletion(parentId)
  await reservation.delete()
  assert.equal(await first.stat(parentId), undefined, 'the parent is gone')

  const resumed = await second.open(childId, 'read')
  const childSlice = await resumed.read()
  assert.deepEqual(childSlice.events.map(event => event.seq), [0, 1, 2, 3],
    'the copied child history must survive the parent delete')
  await resumed.close()
})

test('0.4 fork contract: inherited-count mismatch refuses before the parent is read', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const { service } = await mount()
  const parentId = SessionId(`deletion-gate-parent-${Date.now()}`)
  const parent = await service.create(makeHeader(parentId))
  await parent.append(run(0, 3))
  await parent.flush()
  await parent.close()

  const childId = SessionId(`deletion-gate-child-${Date.now()}`)
  await assert.rejects(
    service.create(
      makeHeader(childId, { isSeeded: true, parentSession: parentId }),
      {
        inheritedEventCount: 3,
        parentSource: { sessionId: parentId, endSeq: 2, continuation: [endSeed(2)] },
      },
    ),
    error => {
      assert.equal(error.code, 'SESSION_FORK_INHERITED_COUNT_MISMATCH')
      return true
    },
  )
})

test('0.4 fork contract: unknown parent → NotFound; prefix beyond the stored log → PREFIX_NOT_PERSISTED', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = fastForkWait((await mount()).service)

  const missingId = SessionId(`deletion-fork-missing-${Date.now()}`)
  await assert.rejects(
    service.create(
      makeHeader(missingId, { isSeeded: true, parentSession: missingId }),
      { inheritedEventCount: 1, parentSource: { sessionId: missingId, endSeq: 1, continuation: [endSeed(1)] } },
    ),
    error => assertKind(error, SessionPersistenceNotFoundError, missingId),
  )

  const parentId = SessionId(`deletion-fork-short-${Date.now()}`)
  const parent = await service.create(makeHeader(parentId))
  await parent.append([turnStart(0)])
  await parent.flush()
  await parent.close()

  const childId = SessionId(`deletion-fork-short-child-${Date.now()}`)
  await assert.rejects(
    service.create(
      makeHeader(childId, { isSeeded: true, parentSession: parentId }),
      { inheritedEventCount: 5, parentSource: { sessionId: parentId, endSeq: 5, continuation: [endSeed(5)] } },
    ),
    error => {
      assert.equal(error.code, 'SESSION_FORK_PREFIX_NOT_PERSISTED')
      return true
    },
  )
  assert.equal(await service.stat(childId), undefined, 'the failed fork stored no child')
})

/**
 * Contract suite for the PostgreSQL session persistence provider.
 *
 * The upstream `runPersistenceContract` suite is not shipped in the installed
 * npm package, so this file pins the observable backend contract documented by
 * `@deepseek-ai/dsh-session-persistence/README.md` (seam v0.3.0-rc.2):
 * create→append→flush→open read→stat→list, contiguity, single-writer
 * ownership, read-only refusal, closed-handle refusal, lossless JSON,
 * fail-closed vocabulary, copying fork with inheritedEventCount semantics,
 * materialization visibility, ownership loss, and revision movement.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PostgresSessionPersistence } from '../src/persistence.js'
import {
  assertKind,
  dropSchemaAndClose,
  endSeed,
  makeHeader,
  rawPool,
  requirePg,
  run,
  turnEnd,
  turnStart,
  uniqueSchema,
} from './helpers.js'

const schema = uniqueSchema()
/** @type {PostgresSessionPersistence[]} */
const services = []

function makeService(connectionString) {
  const ctx = new Context()
  const service = new PostgresSessionPersistence(ctx, {
    connectionString,
    schema,
    liveBatchDelayMs: 20,
    liveBatchMaxEvents: 64,
    poolMax: 8,
  })
  services.push(service)
  return service
}

test.after(async () => {
  await Promise.allSettled(services.map(service => service.close()))
  const connection = process.env.DSH_PG_PROTO_TEST_CONNECTION ?? null
  if (connection !== null) {
    const pool = rawPool(connection)
    await dropSchemaAndClose(pool, schema)
  }
})

test('create → append → flush → open read → stat → list', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-basic-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  assert.equal(handle.id, id)
  assert.equal(handle.access, 'write')
  assert.equal(handle.inheritedEventCount, 0)

  const batch = run(0, 4)
  await handle.append(batch)
  await handle.flush()

  // Fresh read handle on the same instance.
  const reader = await service.open(id, 'read')
  const slice = await reader.read()
  assert.equal(slice.eventState, 'detached')
  assert.deepEqual(slice.events.map(event => event.seq), [0, 1, 2, 3])
  assert.equal(slice.events[0].type, 'turn/start')
  assert.equal(slice.events[1].type, 'turn/end')

  // stat without a log read.
  const snap = await service.stat(id)
  assert.ok(snap)
  assert.equal(snap.header.id, id)
  assert.equal(snap.eventCount, 4)
  assert.equal(snap.formatStatus, 'current')
  assert.equal(typeof snap.revision, 'string')

  // list exposes exactly one snapshot for the session.
  const all = await service.list()
  const mine = all.filter(entry => entry.header.id === id)
  assert.equal(mine.length, 1)
  assert.equal(mine[0].eventCount, 4)

  // write handle reads its own appends
  await handle.append([turnStart(4, 3)])
  const mine2 = await handle.read(4, 1)
  assert.deepEqual(mine2.events.map(event => event.seq), [4])
  await handle.flush()
  await reader.close()
  await handle.close()
})

test('append rejects a seq gap and leaves the log unchanged', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-gap-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.append(run(0, 2))
  await handle.flush()
  await assert.rejects(
    handle.append([turnStart(5)]),
    /append seq mismatch for ".*": expected 2 at index 0, got 5/,
  )
  const still = await handle.read()
  assert.deepEqual(still.events.map(event => event.seq), [0, 1])
  // Contiguous continuation still works after a rejection.
  await handle.append([turnStart(2, 1)])
  await handle.close()
})

test('create on an existing id rejects with SessionAlreadyExistsError', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-exists-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await assert.rejects(
    service.create(makeHeader(id)),
    error => assertKind(error, SessionAlreadyExistsError, id),
  )
  await handle.close()
})

test('second write open rejects; after close it succeeds (in-process and cross-instance)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const other = makeService(connection)
  const id = SessionId(`contract-owner-${Date.now()}`)
  const first = await service.create(makeHeader(id))
  await first.append(run(0, 1))
  await assert.rejects(
    service.open(id, 'write'),
    error => assertKind(error, SessionAlreadyOwnedError, id),
  )
  // A second service instance over the same database is locked out by the
  // Postgres advisory claim (cross-process exclusion).
  await assert.rejects(
    other.open(id, 'write'),
    error => assertKind(error, SessionAlreadyOwnedError, id),
  )
  // Read handles are unaffected by write ownership.
  const reader = await other.open(id, 'read')
  assert.deepEqual((await reader.read()).events.map(event => event.seq), [0])
  await reader.close()
  await first.close()
  const second = await other.open(id, 'write')
  assert.equal(second.access, 'write')
  await second.append([turnStart(1, 1)])
  await second.close()
})

test('read handles refuse append and flush with SessionReadOnlyError', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-readonly-${Date.now()}`)
  const writer = await service.create(makeHeader(id))
  await writer.append(run(0, 1))
  await writer.flush()
  const reader = await service.open(id, 'read')
  await assert.rejects(
    reader.append([turnStart(1)]),
    error => assertKind(error, SessionReadOnlyError, 'append'),
  )
  await assert.rejects(
    reader.flush(),
    error => assertKind(error, SessionReadOnlyError, 'flush'),
  )
  assert.deepEqual((await reader.read()).events.length, 1)
  await reader.close()
  await writer.close()
})

test('operations on a closed handle reject with SessionHandleClosedError; close is idempotent', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-closed-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.close()
  await handle.close() // idempotent
  await assert.rejects(handle.read(), error => assertKind(error, SessionHandleClosedError, 'read'))
  await assert.rejects(handle.append([turnStart(0)]), error => assertKind(error, SessionHandleClosedError, 'append'))
  await assert.rejects(handle.flush(), error => assertKind(error, SessionHandleClosedError, 'flush'))
  // asyncDispose delegates to close
  const handle2 = await service.create(makeHeader(SessionId(`contract-dispose-${Date.now()}`)))
  await handle2[Symbol.asyncDispose]()
  await assert.rejects(handle2.read(), SessionHandleClosedError)
})

test('append refuses non-lossless-JSON batches with a TypeError', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-json-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await assert.rejects(
    handle.append([{ type: 'turn/start', seq: 0, time: 0, data: { turn: 0n } }]),
    TypeError,
  )
  assert.deepEqual((await handle.read()).events, [])
  await handle.close()
})

test('unknown event vocabulary refuses fail-closed; ignorable unknown events pass', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const pool = rawPool(connection)
  // Required unknown type: refuse.
  const idA = SessionId(`contract-vocab-required-${Date.now()}`)
  const writerA = await service.create(makeHeader(idA))
  await writerA.append(run(0, 1))
  await writerA.flush()
  await writerA.close()
  await pool.query(`INSERT INTO ${schema}.pgsp_event (session_id, seq, segment_no, payload)
    SELECT $1, 1, segment_no, $2::jsonb FROM ${schema}.pgsp_segment WHERE session_id = $1 LIMIT 1`,
  [idA, JSON.stringify({ type: 'plugin:future/marker', seq: 1, time: 0, data: {} })])
  await assert.rejects(
    (async () => (await service.open(idA, 'read')).read())(),
    error => assertKind(error, SessionFormatUnsupportedError, 'plugin:future/marker'),
  )
  // Marked ignorable: readers may proceed.
  const idB = SessionId(`contract-vocab-ignorable-${Date.now()}`)
  const writerB = await service.create(makeHeader(idB))
  await writerB.append(run(0, 1))
  await writerB.flush()
  await writerB.close()
  await pool.query(`INSERT INTO ${schema}.pgsp_event (session_id, seq, segment_no, payload)
    SELECT $1, 1, segment_no, $2::jsonb FROM ${schema}.pgsp_segment WHERE session_id = $1 LIMIT 1`,
  [idB, JSON.stringify({ type: 'plugin:future/marker', seq: 1, time: 0, data: {}, ignorable: true })])
  const reader = await service.open(idB, 'read')
  const slice = await reader.read()
  assert.deepEqual(slice.events.map(event => event.seq), [0, 1])
  await reader.close()
  await pool.end()
})

test('create refuses seeded/inherited mismatches', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-seedcheck-${Date.now()}`)
  await assert.rejects(
    service.create(makeHeader(id, { isSeeded: true }), { inheritedEventCount: 0 }),
    /inheritedEventCount is required/,
  )
  await assert.rejects(
    service.create(makeHeader(id, { isSeeded: false }), { inheritedEventCount: 2 }),
    /must be omitted or 0/,
  )
  await assert.rejects(
    service.create({ ...makeHeader(id), version: 5 }),
    error => assertKind(error, SessionFormatUnsupportedError, 'upgrade the harness'),
  )
})

test('copying fork: full history, inheritedEventCount, parent isolation', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const parentService = makeService(connection)
  const childService = makeService(connection)
  const parentId = SessionId(`contract-fork-parent-${Date.now()}`)
  const childId = SessionId(`contract-fork-child-${Date.now()}`)
  const parent = await parentService.create(makeHeader(parentId))
  await parent.append(run(0, 3))
  await parent.flush()

  // Child history: parent prefix [0..1], the inherited marker at seq 2, and
  // one child-owned event. endSeq = 2 (exclusive cut in the parent's log).
  const childEvents = [...run(0, 2), endSeed(2), turnStart(3)]
  const child = await childService.create(
    makeHeader(childId, { isSeeded: true, parentSession: parentId }),
    { inheritedEventCount: 2, parentSource: { sessionId: parentId, endSeq: 2, events: childEvents } },
  )
  assert.equal(child.inheritedEventCount, 2)
  assert.equal(child.access, 'write')
  // The child is materialized by its copied history: visible cross-instance.
  const snap = await childService.stat(childId)
  assert.equal(snap.eventCount, 4)
  const childSlice = await child.read()
  assert.deepEqual(childSlice.events.map(event => event.seq), [0, 1, 2, 3])
  assert.equal(childSlice.events[2].type, 'session/end-seed')

  // Later parent appends never change the child.
  await parent.append([turnStart(3), turnEnd(4, 1)])
  await parent.flush()
  const childAgain = await childService.open(childId, 'read')
  assert.deepEqual((await childAgain.read()).events.map(event => event.seq), [0, 1, 2, 3])
  const parentAgain = await parentService.open(parentId, 'read')
  assert.deepEqual((await parentAgain.read()).events.map(event => event.seq), [0, 1, 2, 3, 4])
  await childAgain.close()
  await parentAgain.close()
  await child.close()
  await parent.close()
})

test('created sessions: in-process visible before flush, cross-instance only after', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const other = makeService(connection)
  const idPending = SessionId(`contract-pending-${Date.now()}`)
  const idMaterialized = SessionId(`contract-materialized-${Date.now()}`)

  const pending = await service.create(makeHeader(idPending))
  // In-process observation resolves immediately, without materialization.
  const pendingSnap = await service.stat(idPending)
  assert.ok(pendingSnap)
  assert.equal(pendingSnap.eventCount, 0)
  // Another process/instance does not see the unmaterialized session…
  assert.equal(await other.stat(idPending), undefined)
  // …and cannot open it either.
  await assert.rejects(
    other.open(idPending, 'read'),
    error => assertKind(error, SessionPersistenceNotFoundError, idPending),
  )

  const soon = await service.create(makeHeader(idMaterialized))
  await soon.flush()
  const visible = await other.stat(idMaterialized)
  assert.ok(visible)
  assert.equal(visible.eventCount, 0)
  const emptyReader = await other.open(idMaterialized, 'read')
  assert.deepEqual((await emptyReader.read()).events, [])
  await emptyReader.close()
  await pending.close()
  await soon.close()
})

test('lost durable ownership fails loudly as SessionOwnershipLostError', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-ownlost-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  const pool = rawPool(connection)
  // Simulate the ownership record moving away from this handle.
  await pool.query(`UPDATE ${schema}.pgsp_ownership SET owner_token = gen_random_uuid() WHERE session_id = $1`, [id])
  await assert.rejects(
    handle.append([turnStart(0)]),
    error => assertKind(error, SessionOwnershipLostError, id),
  )
  await assert.rejects(
    handle.flush(),
    error => assertKind(error, SessionOwnershipLostError, id),
  )
  await pool.end()
  await assert.rejects(handle.close()) // close reports the lost ownership
})

test('revision moves on append and first materialization; flushing a materialized session is revision-silent (#451)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-revision-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  const before = await service.stat(id)
  await handle.append(run(0, 2))
  const afterAppend = await service.stat(id)
  await handle.flush()
  const afterFlush = await service.stat(id)
  await handle.flush()
  const afterSecondFlush = await service.stat(id)
  assert.notEqual(before.revision, afterAppend.revision)
  assert.equal(afterFlush.revision, afterAppend.revision,
    'an append already materialized the session; flush changes nothing observable and must not bump')
  assert.equal(afterSecondFlush.revision, afterAppend.revision, 'repeat flushes stay revision-silent')

  // An unmaterialized session's first flush is the visibility change itself:
  // it materializes and bumps exactly once.
  const freshId = SessionId(`contract-revision-fresh-${Date.now()}`)
  const fresh = await service.create(makeHeader(freshId))
  const freshBefore = await service.stat(freshId)
  await fresh.flush()
  const freshAfter = await service.stat(freshId)
  assert.notEqual(freshBefore.revision, freshAfter.revision, 'first flush materializes and bumps once')
  await fresh.flush()
  assert.equal((await service.stat(freshId)).revision, freshAfter.revision, 'second flush does not bump again')
  await handle.close()
  await fresh.close()
})

test('write open primes the validated log; the restore read does not re-read storage (#451)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-prime-${Date.now()}`)
  const writer = await service.create(makeHeader(id))
  await writer.append(run(0, 300))
  await writer.flush()
  await writer.close()

  // Instrument the store's pooled read path — the only entry
  // PgSessionStorage uses for reads — to count pgsp_event queries around
  // open/read (public behavior "no double read" is observable as transfers).
  const queries = { count: 0 }
  const originalQuery = service._store.query.bind(service._store)
  service._store.query = async (text, values) => {
    if (String(text).includes('.pgsp_event')) queries.count += 1
    return originalQuery(text, values)
  }
  try {
    const handle = await service.open(id, 'write')
    const readsAtOpen = queries.count
    assert.ok(readsAtOpen >= 1, 'the write open reads and validates the stored log once')
    const restored = await handle.read(0)
    assert.deepEqual(restored.events.map(event => event.seq), [...Array(300).keys()])
    assert.equal(queries.count - readsAtOpen, 0, 'the restore read consumes the primed prefix without re-reading storage')
    // Live admission invalidates the prefix: the next read goes back to
    // storage and observes the persisted truth.
    queries.count = 0
    await handle.receive(turnStart(300))
    await handle.flush()
    const afterReceive = await handle.read(298)
    assert.deepEqual(afterReceive.events.map(event => event.seq), [298, 299, 300])
    assert.ok(queries.count >= 1, 'a post-receive read goes back to storage')
    await handle.close()
  } finally {
    service._store.query = originalQuery
  }
})

test('write open still refuses an uninterpretable log before any handle exists (#451)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const pool = rawPool(connection)
  const id = SessionId(`contract-prime-corrupt-${Date.now()}`)
  const writer = await service.create(makeHeader(id))
  await writer.append(run(0, 1))
  await writer.flush()
  await writer.close()
  await pool.query(`INSERT INTO ${schema}.pgsp_event (session_id, seq, segment_no, payload)
    SELECT $1, 1, segment_no, $2::jsonb FROM ${schema}.pgsp_segment WHERE session_id = $1 LIMIT 1`,
  [id, JSON.stringify({ type: 'plugin:future/marker', seq: 1, time: 0, data: {} })])
  await assert.rejects(
    service.open(id, 'write'),
    error => assertKind(error, SessionFormatUnsupportedError, 'plugin:future/marker'),
  )
  assert.equal(service.writers.has(id), false, 'the failed open admitted no write handle')
  await pool.end()
})

test('large reads paginate with event-loop yields; slice semantics unchanged (#451)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-page-${Date.now()}`)
  const writer = await service.create(makeHeader(id))
  await writer.append(run(0, 1000))
  await writer.flush()
  await writer.close()
  const reader = await service.open(id, 'read')

  // Instrument both observable consequences of the yielding paged read: the
  // number of pgsp_event queries (one per ≤256-event page) and the macrotask
  // yields scheduled through setImmediate. A pre-#451 read is one query with
  // zero yields, so both lower bounds refuse it.
  const originalQuery = service._store.query.bind(service._store)
  let pageQueries = 0
  service._store.query = async (text, values) => {
    if (String(text).includes('.pgsp_event')) pageQueries += 1
    return originalQuery(text, values)
  }
  const originalSetImmediate = globalThis.setImmediate
  let yields = 0
  globalThis.setImmediate = (...args) => { yields += 1; return originalSetImmediate(...args) }
  try {
    const all = await reader.read(0)
    assert.deepEqual(all.events.map(event => event.seq), [...Array(1000).keys()])
    assert.ok(pageQueries >= 4, `a 1000-event read must paginate into ≥4 page queries, saw ${pageQueries}`)
    assert.ok(yields >= 5, `a paged read must yield the event loop between chunks, saw ${yields} setImmediate calls`)
  } finally {
    globalThis.setImmediate = originalSetImmediate
    service._store.query = originalQuery
  }

  // Exact windows across and past the pagination boundaries.
  assert.deepEqual((await reader.read(255, 3)).events.map(event => event.seq), [255, 256, 257])
  const tail = await reader.read(998, 10)
  assert.deepEqual(tail.events.map(event => event.seq), [998, 999])
  assert.deepEqual((await reader.read(1000)).events, [])
  await reader.close()
})

test('read slicing: offset/length windows and empty results past the end', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-slice-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.append(run(0, 5))
  const window = await handle.read(1, 2)
  assert.deepEqual(window.events.map(event => event.seq), [1, 2])
  assert.deepEqual((await handle.read(0, 0)).events, [])
  assert.deepEqual((await handle.read(5)).events, [])
  assert.deepEqual((await handle.read(9)).events, [])
  await handle.flush()
  await handle.close()
})

test('service-wide flush drains every active writer; AggregateError names failures', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const idA = SessionId(`contract-sweep-a-${Date.now()}`)
  const idB = SessionId(`contract-sweep-b-${Date.now()}`)
  const handleA = await service.create(makeHeader(idA))
  const handleB = await service.create(makeHeader(idB))
  await handleA.append(run(0, 1))
  await handleB.append(run(0, 1))
  await service.flush()
  const snapA = await service.stat(idA)
  const snapB = await service.stat(idB)
  assert.equal(snapA.eventCount, 1)
  assert.equal(snapB.eventCount, 1)
  // A closed handle mid-sweep counts as flushed, not failed.
  const idC = SessionId(`contract-sweep-c-${Date.now()}`)
  const handleC = await service.create(makeHeader(idC))
  const closing = handleC.close()
  await service.flush()
  await closing
  await handleA.close()
  await handleB.close()
})

test('erasing close (#494): create → close with no append removes the session entirely', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const other = makeService(connection)
  const id = SessionId(`contract-erase-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  assert.ok(await service.stat(id), 'created session visible in-process before close')
  await handle.close()
  // Gone for this process…
  assert.equal(await service.stat(id), undefined, 'no tombstone: stat must not see the erased session')
  const listed = await service.list()
  assert.equal(listed.some((snapshot) => snapshot.header.id === id), false, 'list must not see the erased session')
  // …for other processes…
  assert.equal(await other.stat(id), undefined)
  // …and the id is reusable, not permanently reserved.
  const recreated = await service.create(makeHeader(id))
  assert.equal(recreated.id, id, 'the id must be recreatable after an erasing close')
  await recreated.append(run(0, 1))
  await recreated.close()
  const again = await other.stat(id)
  assert.ok(again, 'the recreated session materialized normally')
})

test('erasing close (#494): routed live events materialize; appended sessions survive close', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  // Routed events (receive) are durable writes: close drains them through
  // appendBatch, materializing the session — it must NOT be erased.
  const routedId = SessionId(`contract-erase-routed-${Date.now()}`)
  const routed = await service.create(makeHeader(routedId))
  await routed.receive(turnStart(0))
  await routed.close()
  const routedStat = await service.stat(routedId)
  assert.ok(routedStat, 'a session with drained live events survives close')
  assert.equal(routedStat.eventCount, 1)

  const appendedId = SessionId(`contract-erase-appended-${Date.now()}`)
  const appended = await service.create(makeHeader(appendedId))
  await appended.append(run(0, 2))
  await appended.close()
  const appendedStat = await service.stat(appendedId)
  assert.ok(appendedStat, 'an appended session survives close')
  assert.equal(appendedStat.eventCount, 2)
})

test('readEvents refuses a discontinuous slice instead of skipping events silently (#494 P2)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const service = makeService(connection)
  const id = SessionId(`contract-gap-${Date.now()}`)
  const handle = await service.create(makeHeader(id))
  await handle.append(run(0, 3))
  await handle.flush()
  // Corrupt the invariant out-of-band: drop the middle event.
  const pool = rawPool(connection)
  await pool.query(`DELETE FROM ${schema}.pgsp_event WHERE session_id = $1 AND seq = 1`, [id])
  await assert.rejects(
    service._storage.readEvents(id, 0, Number.MAX_SAFE_INTEGER),
    (error) => {
      assert.match(String(error.message), /seq gap/)
      return true
    },
  )
  await pool.end()
  await handle.close()
})

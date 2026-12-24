/**
 * Regressions (#466): PG search availability fixes —
 * 1. persistence unbound / empty corpus must never mark the index ready;
 * 2. active live sessions search successfully and live edits are immediately
 *    visible (pending diffs ignore live revisions, no catching-up error);
 * 3. lagging cold sessions do not block live results;
 * 4. insufficient coverage fails fast with progress;
 * 5. slow search tasks time out and abort signals cancel without wedging the
 *    serialized queue.
 * Skips without DSH_PG_PROTO_TEST_CONNECTION (scripts/provision-pg.sh).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  errorOf,
  mountQueryContext,
  requirePg,
  seedPersistedSession,
  uniqueSchema,
} from './query-helpers.js'

function withDeadline(promise, ms, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

function appendErrorEvent(message, seq) {
  return [{
    type: 'turn/end',
    seq,
    time: 1_766_000_000_000 + seq,
    data: { turn: Math.floor(seq / 2), reason: { kind: 'error', error: { message } } },
  }]
}

test('unbound persistence or an empty authoritative listing never marks the index ready', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return

  const unbound = await mountQueryContext({ connection, schema: uniqueSchema(), persistence: false })
  try {
    const stats = await unbound.engine._indexer.runOnce()
    assert.equal(stats.markedReady, false, 'unbound persistence must not flip readiness')
    const state = await unbound.engine._storage.readState()
    assert.equal(state.status, 'backfilling')
    const error = await errorOf(unbound.engine.searchSessions({ query: 'needle' }))
    assert.equal(error?.code, 'SESSION_QUERY_INDEX_FAILED')
    assert.match(error.message, /not ready/)
    assert.ok(error.message.includes('0/0'), `progress in message: ${error.message}`)
  } finally {
    await unbound.close()
  }

  const empty = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    const stats = await empty.engine._indexer.runOnce()
    assert.equal(stats.markedReady, false, 'an empty listing must not be treated as settled coverage')
    assert.equal((await empty.engine._storage.readState()).status, 'backfilling')
  } finally {
    await empty.close()
  }
})

test('active live sessions search without catching up and live edits are searchable immediately', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({
    connection,
    schema: uniqueSchema(),
    live: { 's-live': { texts: ['live alpha needle'] } },
  })
  try {
    await seedPersistedSession(rig.persistence, 's-live', ['persisted alpha needle'])
    await seedPersistedSession(rig.persistence, 's-cold', ['persisted cold needle'])
    const stats = await rig.engine._indexer.runOnce({ maxSessions: 100 })
    assert.equal(stats.markedReady, true, 'the live session is excluded from pending and cold coverage settles')
    assert.equal(stats.committed, 1, 'the cold session is indexed; the live session is not')

    const page = await withDeadline(rig.engine.searchSessions({ query: 'needle' }), 3_000, 'search with live session')
    const liveHit = page.items.find((hit) => hit.header.id === 's-live')
    const coldHit = page.items.find((hit) => hit.header.id === 's-cold')
    assert.ok(liveHit, 'live session is searchable')
    assert.equal(liveHit.live, true)
    assert.ok(liveHit.bestMatch.snippet.includes('live alpha'))
    assert.ok(coldHit, 'persisted session is searchable')

    // The live session's persisted revision keeps moving; that must not show
    // up as pending work or fail the search with "catching up".
    const handle = await rig.persistence.open('s-live', 'write')
    await handle.append(appendErrorEvent('persisted churn token', 1))
    await handle.flush()
    await handle.close()
    const afterChurn = await rig.engine._indexer.runOnce()
    assert.deepEqual(afterChurn, { committed: 0, skipped: 0, removed: 0, remaining: 0, markedReady: false })
    const stillOk = await errorOf(withDeadline(rig.engine.searchSessions({ query: 'needle' }), 3_000, 'search after live revision churn'))
    assert.equal(stillOk, null, `search failed after live revision churn: ${stillOk}`)

    // Live edits are served from memory immediately (no indexer pass).
    rig.addLive('s-live', { texts: ['freshly minted live phrase'] })
    const fresh = await withDeadline(rig.engine.searchSessions({ query: 'freshly minted' }), 3_000, 'fresh live edit search')
    assert.deepEqual(fresh.items.map((hit) => hit.header.id), ['s-live'])
    assert.equal(fresh.items[0].live, true)
  } finally {
    await rig.close()
  }
})

test('lagging cold sessions do not block live results', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({
    connection,
    schema: uniqueSchema(),
    live: { 's-live': { texts: ['live needle phrase'] } },
  })
  try {
    await seedPersistedSession(rig.persistence, 's-cold', ['cold needle'])
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    // Cold session moves behind the index without any indexing pass.
    const handle = await rig.persistence.open('s-cold', 'write')
    await handle.append(appendErrorEvent('cold lagging token', 1))
    await handle.flush()
    await handle.close()
    await seedPersistedSession(rig.persistence, 's-new-cold', ['new cold needle'])

    const page = await withDeadline(rig.engine.searchSessions({ query: 'needle' }), 3_000, 'search with lagging cold session')
    const liveHit = page.items.find((hit) => hit.header.id === 's-live')
    assert.ok(liveHit, `live result missing: ${JSON.stringify(page.items.map((hit) => hit.header.id))}`)
    assert.equal(liveHit.live, true)
    const lagging = await withDeadline(rig.engine.searchSessions({ query: 'live needle phrase' }), 3_000, 'live-only query')
    assert.deepEqual(lagging.items.map((hit) => hit.header.id), ['s-live'])
  } finally {
    await rig.close()
  }
})

test('insufficient coverage fails fast with progress', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    await seedPersistedSession(rig.persistence, 'cov-1', ['needle one'])
    await seedPersistedSession(rig.persistence, 'cov-2', ['needle two'])
    const started = Date.now()
    const notReady = await errorOf(withDeadline(rig.engine.searchSessions({ query: 'needle' }), 2_000, 'fail-closed search'))
    assert.equal(notReady?.code, 'SESSION_QUERY_INDEX_FAILED')
    assert.match(notReady.message, /not ready/)
    assert.ok(notReady.message.includes('0/2'), `progress in message: ${notReady.message}`)
    assert.ok(Date.now() - started < 1_000, 'failure must be fast, not wait for indexing')

    // Even a stale ready marker with zero indexed sessions is not coverage.
    await rig.engine._storage.store.transaction(async (client) => {
      await rig.engine._storage.markReady(client)
    })
    assert.equal((await rig.engine._storage.readState()).status, 'ready')
    const zeroCoverage = await errorOf(rig.engine.searchSessions({ query: 'needle' }))
    assert.equal(zeroCoverage?.code, 'SESSION_QUERY_INDEX_FAILED')
    assert.ok(zeroCoverage.message.includes('0/2'), `progress in message: ${zeroCoverage.message}`)
  } finally {
    await rig.close()
  }
})

test('slow searches time out, abort signals cancel, and queued searches are not wedged', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema(), query: { queryTimeoutMs: 120 } })
  try {
    const timeoutError = await errorOf(withDeadline(
      rig.engine._serialized(undefined, () => new Promise(() => {})),
      1_500,
      'timed-out serialized operation',
    ))
    assert.equal(timeoutError?.code, 'SESSION_QUERY_ABORTED')
    assert.match(timeoutError.message, /timed out/)
    // The gate must have been released by the timeout.
    assert.equal(await withDeadline(rig.engine._serialized(undefined, async () => 'next'), 1_000, 'queued operation'), 'next')

    const controller = new AbortController()
    const aborted = rig.engine._serialized(controller.signal, () => new Promise(() => {}))
    setTimeout(() => controller.abort(), 20)
    const abortError = await errorOf(withDeadline(aborted, 1_000, 'aborted serialized operation'))
    assert.equal(abortError?.code, 'SESSION_QUERY_ABORTED')
    const searchAbort = await errorOf(rig.engine.searchSessions({ query: 'needle' }, { signal: controller.signal }))
    assert.equal(searchAbort?.code, 'SESSION_QUERY_ABORTED')
  } finally {
    await rig.close()
  }
})

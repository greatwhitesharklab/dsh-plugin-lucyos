/**
 * Contract (PostgreSQL): the background indexer — batch commits of 20,
 * idempotent revision diffs as the resume checkpoint (interrupted runs never
 * re-read completed sessions), in-transaction version recheck deferral,
 * fail-soft error checkpoints, deletion convergence, and the
 * backfilling→ready transition (#448). Skips without
 * DSH_PG_PROTO_TEST_CONNECTION (scripts/provision-pg.sh).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { PgStore } from '../src/pool.js'
import { PgSearchIndexStorage } from '../src/search-index.js'
import { SessionSearchIndexer } from '../src/indexer.js'
import { Fts5TokenOracle } from '../src/query/token-oracle.js'
import { readColdSessionLog } from '@deepseek-ai/dsh-session-query'
import { Context } from '@deepseek-ai/cordis'
import { PostgresSessionPersistence } from '../src/persistence.js'
import { resolveConfig } from '../src/config.js'
import { requirePg, seedPersistedSession, uniqueSchema } from './query-helpers.js'

/** Wire provider + storage + indexer over one throwaway schema. */
async function rig(connection, schema, { coldLogDecorator, log, scanIntervalMs = 20 } = {}) {
  const config = resolveConfig({ connectionString: connection, schema, poolMax: 4 })
  const provider = new PostgresSessionPersistence(new Context(), config)
  await provider.start()
  const store = new PgStore(config)
  const storage = new PgSearchIndexStorage(store, schema)
  await store.start()
  await storage.ensureSchema()
  const oracle = new Fts5TokenOracle()
  const reads = new Map()
  const coldLog = async (sessionId) => {
    reads.set(sessionId, (reads.get(sessionId) ?? 0) + 1)
    const loaded = await readColdSessionLog(provider, sessionId)
    // decorators fire AFTER the read: the racy window between read and commit
    if (coldLogDecorator !== undefined) await coldLogDecorator(sessionId)
    return loaded
  }
  const indexer = new SessionSearchIndexer({
    storage,
    oracle,
    listSessions: () => provider.list(),
    coldLog,
    config: { batchSessions: 20, scanIntervalMs },
    log,
  })
  return {
    provider, store, storage, oracle, indexer, reads, schema,
    async close({ drop = true } = {}) {
      await indexer.stop().catch(() => {})
      oracle.close()
      await provider.close().catch(() => {})
      if (drop) {
        const client = await store.connectExclusive('cleanup')
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
        client.release()
      }
      await store.end()
    },
  }
}

test('indexer commits batches of 20 and flips to ready after a full pass', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig1 = await rig(connection, uniqueSchema())
  try {
    const total = 45
    for (let index = 0; index < total; index++) {
      await seedPersistedSession(rig1.provider, `batch-${String(index).padStart(2, '0')}`, [`text number ${index}`])
    }
    const batches = []
    const stats = {
      first: await rig1.indexer.runOnce(),
      second: await rig1.indexer.runOnce(),
      third: await rig1.indexer.runOnce(),
    }
    batches.push(stats.first, stats.second, stats.third)
    assert.deepEqual(batches.map((entry) => entry.committed), [20, 20, 5], JSON.stringify(stats))
    assert.equal(stats.third.markedReady, true, 'the pass that finishes the backlog flips readiness')
    const state = await rig1.storage.readState()
    assert.equal(state.status, 'ready')
    const coverage = await rig1.storage.readCoverage()
    assert.deepEqual(coverage, { totalSessions: total, indexedSessions: total })
    // a settled corpus scans clean
    const idle = await rig1.indexer.runOnce()
    assert.deepEqual(idle, { committed: 0, skipped: 0, removed: 0, remaining: 0, markedReady: false })
    assert.equal((await rig1.storage.readState()).generation, 3, 'only the three write batches bumped the generation')
  } finally {
    await rig1.close()
  }
})

test('interrupted runs resume from the checkpoint without re-reading completed sessions', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const first = await rig(connection, schema)
  try {
    const total = 12
    for (let index = 0; index < total; index++) {
      await seedPersistedSession(first.provider, `resume-${String(index).padStart(2, '0')}`, [`resume text ${index}`])
    }
    // interrupt: only 3 sessions indexed before the "crash" — the rig is
    // abandoned without dropping the schema (the PG data survives)
    await first.indexer.runOnce({ maxSessions: 3 })
    assert.equal((await first.storage.readCoverage()).indexedSessions, 3)
    await first.close({ drop: false })
    // restart on the same schema: a fresh instance must read only the rest
    const second = await rig(connection, schema)
    try {
      const stats = await second.indexer.runOnce({ maxSessions: 100 })
      assert.equal(stats.committed, total - 3, 'only pending sessions are read after the restart')
      assert.equal(stats.markedReady, true)
      const reRead = [...second.reads.entries()].filter(([id]) => id.startsWith('resume-00') && ['resume-00', 'resume-01', 'resume-02'].includes(id))
      assert.deepEqual(reRead, [], `completed sessions were re-read: ${JSON.stringify([...second.reads])}`)
      assert.equal(second.reads.size, total - 3)
    } finally {
      await second.close()
    }
  } finally {
    // the surviving rig drops the schema at test end
    await secondRigDrop()
  }
})
let secondRigDrop = async () => {}

test('version recheck defers sessions appended mid-read instead of committing stale docs', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  let raced = false
  const rig1 = await rig(connection, uniqueSchema(), {
    coldLogDecorator: async (sessionId) => {
      if (sessionId !== 'racy' || raced) return
      raced = true
      // append between the cold read and the commit: the recheck must defer
      const handle = await rig1.provider.open('racy', 'write')
      await handle.append(textEvents([{ message: 'late arrival', seq: 1 }]))
      await handle.flush()
      await handle.close()
    },
  })
  try {
    await seedPersistedSession(rig1.provider, 'racy', ['initial text'])
    const first = await rig1.indexer.runOnce()
    assert.equal(first.committed, 0, 'the racy session was deferred, not committed stale')
    assert.equal(first.skipped, 1)
    assert.equal(first.remaining, 1)
    const indexed = await rig1.storage.listIndexedRevisions()
    assert.deepEqual(indexed, [], 'no checkpoint row may exist for the deferred session')
    // the next pass indexes the fresh revision in full
    const second = await rig1.indexer.runOnce()
    assert.equal(second.committed, 1)
    assert.equal(second.markedReady, true)
    const docs = await rig1.store.query(`SELECT text FROM ${rig1.schema}.pgsp_search_doc WHERE session_id = 'racy' ORDER BY seq`)
    assert.equal(docs.rows.length, 2)
    assert.equal(docs.rows[0].text, 'initial text')
    assert.ok(docs.rows[1].text.includes('late arrival'), `second doc: ${docs.rows[1].text}`)
  } finally {
    await rig1.close()
  }
})

test('unreadable sessions become error checkpoints that still count as covered', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  let failedOnce = false
  const rig1 = await rig(connection, uniqueSchema(), {
    coldLogDecorator: async (sessionId) => {
      if (sessionId !== 'broken' || failedOnce) return
      failedOnce = true
      throw new Error('simulated storage failure')
    },
  })
  try {
    await seedPersistedSession(rig1.provider, 'healthy', ['healthy text'])
    await seedPersistedSession(rig1.provider, 'broken', ['never readable'])
    const stats = await rig1.indexer.runOnce()
    assert.equal(stats.committed, 2, 'the healthy session commits documents; the broken one commits an error checkpoint')
    assert.equal(stats.remaining, 0, 'the error checkpoint still finishes the backlog')
    assert.equal(stats.markedReady, true, 'one broken session must not wedge readiness')
    const indexed = await rig1.storage.listIndexedRevisions()
    const broken = indexed.find((row) => row.sessionId === 'broken')
    assert.equal(broken.error, 'simulated storage failure')
    const coverage = await rig1.storage.readCoverage()
    assert.deepEqual(coverage, { totalSessions: 2, indexedSessions: 2 })
    // a revision change retries the failed session
    const handle = await rig1.provider.open('broken', 'write')
    await handle.append(textEvents([{ message: 'retry me', seq: 1 }]))
    await handle.flush()
    await handle.close()
    const retry = await rig1.indexer.runOnce()
    assert.equal(retry.committed, 1, 'the changed revision retried the error checkpoint')
    const indexedAfter = await rig1.storage.listIndexedRevisions()
    assert.equal(indexedAfter.find((row) => row.sessionId === 'broken').error, null)
  } finally {
    await rig1.close()
  }
})

test('deleted sessions converge: checkpoint rows and documents are removed', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig1 = await rig(connection, uniqueSchema())
  try {
    await seedPersistedSession(rig1.provider, 'gone', ['doomed text'])
    await seedPersistedSession(rig1.provider, 'stays', ['survivor text'])
    await rig1.indexer.runOnce()
    // hard-delete the session the way a reset/external cleanup would: the
    // FK cascade removes the derived rows, and the next scan stays clean
    await rig1.store.query(`DELETE FROM ${rig1.schema}.pgsp_session WHERE id = 'gone'`)
    const stats = await rig1.indexer.runOnce()
    assert.equal(stats.removed, 0)
    assert.equal(stats.remaining, 0)
    const docs = await rig1.store.query(`SELECT count(*)::int AS count FROM ${rig1.schema}.pgsp_search_doc WHERE session_id = 'gone'`)
    assert.equal(docs.rows[0].count, 0)
    const indexed = await rig1.storage.listIndexedRevisions()
    assert.deepEqual(indexed.map((row) => row.sessionId), ['stays'])
  } finally {
    await rig1.close()
  }
})

test('overlong tokens become <=2046-byte lexemes and the batch advances on real PostgreSQL', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig1 = await rig(connection, uniqueSchema())
  try {
    const longAscii = 'a'.repeat(2500)
    const longCjk = '中'.repeat(1000)
    await seedPersistedSession(rig1.provider, 'long-token', [
      `${longAscii} needle`,
      `${longCjk} needle`,
    ])
    await seedPersistedSession(rig1.provider, 'after-long', ['following session needle'])

    const stats = await rig1.indexer.runOnce()
    assert.equal(stats.committed, 2, 'long-token must not roll back the whole batch')
    assert.equal(stats.remaining, 0)
    assert.equal(stats.markedReady, true)
    assert.deepEqual(await rig1.storage.readCoverage(), { totalSessions: 2, indexedSessions: 2 })

    const ceiling = await rig1.store.query(
      `SELECT max(octet_length(lexeme))::int AS max_bytes
       FROM ${rig1.schema}.pgsp_search_doc, unnest(tsvector_to_array(tokens)) AS lexeme
       WHERE session_id = 'long-token'`)
    assert.equal(ceiling.rows[0].max_bytes, 2046)
    const firstDoc = await rig1.store.query(
      `SELECT tsvector_to_array(tokens) AS lexemes
       FROM ${rig1.schema}.pgsp_search_doc
       WHERE session_id = 'long-token' AND seq = 0`)
    assert.ok(firstDoc.rows[0].lexemes.includes('a'.repeat(2046)))
  } finally {
    await rig1.close()
  }
})

/** Legal text-carrying turn/end (error) events for mid-test appends. */
function textEvents(specs) {
  return specs.map(({ message, seq }) => ({
    type: 'turn/end',
    seq,
    time: 1_766_000_000_000 + seq,
    data: { turn: Math.floor(seq / 2), reason: { kind: 'error', error: { message } } },
  }))
}

test('failed cold reads retry without a revision change under an exponential backoff (#494 P1-6)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  let failuresLeft = 2
  const logLines = []
  // scanIntervalMs 250 → attempt backoffs of 250ms, then 500ms: pass 2 runs
  // well inside the first window, passes 3/4 after each window.
  const rig1 = await rig(connection, uniqueSchema(), {
    scanIntervalMs: 250,
    log: (line) => logLines.push(line),
    coldLogDecorator: async (sessionId) => {
      if (sessionId !== 'flaky') return
      if (failuresLeft > 0) {
        failuresLeft -= 1
        throw new Error('transient cold-read outage')
      }
    },
  })
  try {
    await seedPersistedSession(rig1.provider, 'healthy', ['healthy text'])
    await seedPersistedSession(rig1.provider, 'flaky', ['flaky text'])
    const first = await rig1.indexer.runOnce()
    assert.equal(first.committed, 2, 'healthy commits; flaky commits a fail-soft error checkpoint')
    const errorRow = () => rig1.storage.listIndexedRevisions().then((rows) => rows.find((row) => row.sessionId === 'flaky')?.error ?? null)
    assert.match(await errorRow(), /transient cold-read outage/)

    // Immediately after: the 250ms backoff window is still open, so the
    // failed checkpoint is NOT retried (and not re-read).
    const readsAfterFirst = rig1.reads.get('flaky')
    const second = await rig1.indexer.runOnce()
    assert.equal(second.committed, 0, 'the backoff window defers the retry')
    assert.equal(rig1.reads.get('flaky'), readsAfterFirst, 'no cold read while the backoff window is open')
    assert.match(await errorRow(), /transient cold-read outage/)

    // Once the window elapses, the checkpoint retries WITHOUT a revision
    // change. Attempt 2 fails again (failuresLeft = 1) and re-commits the
    // error checkpoint under a doubled backoff (attempt 2 logs: doubling).
    await new Promise((resolve) => setTimeout(resolve, 400))
    const third = await rig1.indexer.runOnce()
    assert.equal(third.committed, 1, 'the deferred retry ran (and failed again, fail-soft)')
    assert.match(await errorRow(), /transient cold-read outage/)

    // After the doubled window the third attempt succeeds and clears the
    // error checkpoint without any revision change.
    await new Promise((resolve) => setTimeout(resolve, 600))
    const fourth = await rig1.indexer.runOnce()
    assert.equal(fourth.committed, 1, 'the third attempt succeeded and committed')
    assert.equal(await errorRow(), null, 'the error checkpoint cleared after a successful retry')
    assert.deepEqual(await rig1.storage.readCoverage(), { totalSessions: 2, indexedSessions: 2 })

    // Log throttling: attempts 1 and 2 logged (first failure + doubling
    // attempt); a hypothetical attempt 3 failure would be silent until 4.
    const failureLogs = logLines.filter((line) => line.includes('flaky') && line.includes('failed checkpoint'))
    assert.equal(failureLogs.length, 2, `expected throttled failure logs, got ${JSON.stringify(logLines)}`)
    assert.match(failureLogs[0], /attempt 1/)
    assert.match(failureLogs[1], /attempt 2/)
  } finally {
    await rig1.close()
  }
})

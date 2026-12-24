/**
 * Regression (#448 follow-up): the background loop must make progress on its
 * own. `start()` schedules a `#tick` inside the single-flight queue; if the
 * tick re-enters `runOnce()` (which enqueues `#scanPass` behind the queue) it
 * waits forever for itself, so `listSessions` is never called, nothing is
 * committed, and `stop()` hangs on the same queue. Drives `start()` with
 * fake dependencies, so it needs no PostgreSQL server.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionSearchIndexer } from '../src/indexer.js'

function withDeadline(promise, ms, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

test('start() drives the background scan loop, commits, and stop() resolves', async () => {
  const snapshot = {
    header: { id: 'bg-1', version: 1, createdAt: 1, cwd: '/tmp' },
    revision: 1,
  }
  let listCalls = 0
  const commits = []
  let markedReady = false
  let transactionCount = 0
  let resolveCommitted
  const committed = new Promise((resolve) => { resolveCommitted = resolve })

  const storage = {
    store: {
      transaction: async (operation) => {
        transactionCount += 1
        await operation({ query: async () => ({ rows: [] }) })
      },
    },
    listIndexedRevisions: async () => [],
    deleteSessions: async () => {},
    readStoredRevisions: async (client, sessionIds) => (
      new Map(sessionIds.map((id) => [id, String(snapshot.revision)]))
    ),
    commitBatch: async (client, entries) => { commits.push(...entries) },
    readStateVia: async () => ({ status: 'backfilling', generation: 0, indexVersion: 1 }),
    markReady: async () => { markedReady = true },
  }

  const indexer = new SessionSearchIndexer({
    storage,
    oracle: { tokens: async (text) => text.split(/\s+/) },
    listSessions: async () => {
      listCalls += 1
      return [snapshot]
    },
    coldLog: async () => ({ header: snapshot.header, events: [], inheritedEventCount: 0 }),
    config: { batchSessions: 20, scanIntervalMs: 60_000 },
    onCommitted: () => resolveCommitted(),
  })

  try {
    indexer.start()
    // Before the fix, #tick awaits a runOnce() queued behind itself forever:
    // listSessions is never called and the deadline below expires (red).
    await withDeadline(committed, 1000, 'background scan pass')
    assert.equal(listCalls, 1, 'start() must drive the background scan loop')
    assert.equal(commits.length, 1, 'the background pass commits the pending session batch')
    assert.equal(commits[0].sessionId, 'bg-1')
    assert.equal(markedReady, true, 'the completed background pass flips readiness')
    assert.equal(transactionCount, 1)
    await withDeadline(indexer.stop(), 1000, 'indexer.stop()')
  } finally {
    // Cleanup must never hang the suite even when the fixed path failed above.
    await withDeadline(indexer.stop(), 500, 'indexer.stop() cleanup').catch(() => {})
  }
})

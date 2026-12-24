/**
 * Regressions (#466): `runOnce` honors a wall-clock budget and AbortSignal,
 * returning partial progress or cancelling instead of wedging the queue on a
 * slow session. Uses fake storage, so it needs no PostgreSQL server.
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

function fakeStorage(snapshots, committed, state) {
  return {
    store: {
      transaction: async (operation) => operation({ query: async () => ({ rows: [] }) }),
    },
    listIndexedRevisions: async () => [...committed.values()].map((entry) => ({
      sessionId: entry.sessionId,
      revision: entry.revision,
      error: entry.error ?? null,
    })),
    deleteSessions: async () => {},
    readStoredRevisions: async (_client, sessionIds) => new Map(
      sessionIds.map((id) => [id, String(snapshots.get(id).revision)])),
    commitBatch: async (_client, entries) => {
      for (const entry of entries) committed.set(entry.sessionId, entry)
    },
    readStateVia: async () => ({ status: state.ready ? 'ready' : 'backfilling', generation: 0, indexVersion: 1 }),
    markReady: async () => { state.ready = true },
  }
}

function buildIndexer({ delayMs }) {
  const snapshots = new Map([0, 1, 2].map((index) => [`slow-${index}`, {
    header: { id: `slow-${index}`, version: 4, createdAt: index, cwd: '/tmp' },
    revision: 1,
    text: `text ${index}`,
  }]))
  const committed = new Map()
  const state = { ready: false }
  const indexer = new SessionSearchIndexer({
    storage: fakeStorage(snapshots, committed, state),
    oracle: { tokens: async (text) => text.split(/\s+/) },
    listSessions: async () => [...snapshots.values()].map(({ header, revision }) => ({ header, revision })),
    coldLog: async (sessionId, signal) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          const error = new Error('aborted')
          error.name = 'AbortError'
          error.code = 'ABORT_ERR'
          reject(error)
        }, { once: true })
      })
      const snapshot = snapshots.get(sessionId)
      return { header: snapshot.header, events: [], inheritedEventCount: 0 }
    },
    config: { batchSessions: 1, scanIntervalMs: 60_000 },
  })
  return { indexer, committed, state }
}

test('runOnce stops within its time budget and returns partial progress', async () => {
  const { indexer, committed, state } = buildIndexer({ delayMs: 200 })
  const started = Date.now()
  const stats = await withDeadline(indexer.runOnce({ timeBudgetMs: 40 }), 1_000, 'budgeted runOnce')
  assert.ok(Date.now() - started < 300, `budgeted pass took ${Date.now() - started}ms`)
  assert.equal(stats.committed, 0)
  assert.equal(stats.remaining, 3)
  assert.equal(stats.markedReady, false)
  assert.equal(committed.size, 0)
  assert.equal(state.ready, false)
})

test('runOnce cancels promptly on AbortSignal and the queue keeps working', async () => {
  const { indexer, committed } = buildIndexer({ delayMs: 200 })
  const controller = new AbortController()
  const started = Date.now()
  const pending = indexer.runOnce({ signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  const error = await withDeadline(pending.then(() => null, (caught) => caught), 1_000, 'aborted runOnce')
  assert.ok(error instanceof Error)
  assert.equal(error.name, 'AbortError')
  assert.ok(Date.now() - started < 150, `abort took ${Date.now() - started}ms`)
  assert.equal(committed.size, 0)

  // A follow-up pass must not be stuck behind the cancelled one.
  const next = await withDeadline(indexer.runOnce(), 2_000, 'post-abort runOnce')
  assert.equal(next.committed, 1)
})

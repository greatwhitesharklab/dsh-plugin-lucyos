/**
 * Regression (#458): an overlong FTS5 token (>2046 UTF-8 bytes) must not make
 * the whole indexer batch roll back forever. These tests drive the indexer
 * through a fake storage that enforces PostgreSQL's tsvector lexeme byte
 * ceiling, so they need no PostgreSQL server.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionSearchIndexer } from '../src/indexer.js'
import { Fts5TokenOracle } from '../src/query/token-oracle.js'

/** PostgreSQL's tsvector/tsquery lexeme byte ceiling. */
const TSVECTOR_MAX_LEXEME_BYTES = 2046

function withDeadline(promise, ms, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** Parse quoted lexemes back out of a tsvector literal. */
function parseLexemes(literal) {
  const lexemes = []
  for (const match of literal.matchAll(/'((?:[^']|'')*)'/g)) {
    lexemes.push(match[1].replaceAll("''", "'"))
  }
  return lexemes
}

/** A single turn/end error event carrying the given text. */
function errorEvents(message) {
  return [{
    type: 'turn/end',
    seq: 0,
    time: 1_766_000_000_000,
    data: { turn: 0, reason: { kind: 'error', error: { message } } },
  }]
}

/**
 * Fake search-index storage mirroring PostgreSQL's hard tsvector lexeme
 * ceiling: committing an overlong lexeme throws the same "word is too long"
 * error that used to roll back the whole batch.
 */
function fakeStorage(snapshots, committed, { failCommit } = {}) {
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
      for (const entry of entries) {
        failCommit?.(entry)
        for (const document of entry.documents) {
          for (const lexeme of parseLexemes(document.tokensLiteral)) {
            const bytes = Buffer.byteLength(lexeme, 'utf8')
            if (bytes > TSVECTOR_MAX_LEXEME_BYTES) {
              throw new Error(`word is too long (${bytes} bytes, max ${TSVECTOR_MAX_LEXEME_BYTES} bytes)`)
            }
          }
        }
        committed.set(entry.sessionId, entry)
      }
    },
    readStateVia: async () => ({ status: 'backfilling', generation: 0, indexVersion: 1 }),
    markReady: async () => {},
  }
}

test('overlong tokens are byte-truncated and the indexer batch advances', async () => {
  const oracle = new Fts5TokenOracle()
  try {
    const longAscii = 'a'.repeat(2500)
    const longCjk = '中'.repeat(1000)
    const snapshots = new Map([
      ['a-long-ascii', {
        header: { id: 'a-long-ascii', version: 4, createdAt: 1, cwd: '/tmp' },
        revision: 1,
        text: `${longAscii} needle`,
      }],
      ['b-long-cjk', {
        header: { id: 'b-long-cjk', version: 4, createdAt: 2, cwd: '/tmp' },
        revision: 2,
        text: `${longCjk} needle`,
      }],
    ])
    const committed = new Map()
    const indexer = new SessionSearchIndexer({
      storage: fakeStorage(snapshots, committed),
      oracle,
      listSessions: async () => [...snapshots.values()].map(({ header, revision }) => ({ header, revision })),
      coldLog: async (sessionId) => {
        const snapshot = snapshots.get(sessionId)
        return { header: snapshot.header, events: errorEvents(snapshot.text), inheritedEventCount: 0 }
      },
      config: { batchSessions: 1, scanIntervalMs: 20 },
    })

    const first = await indexer.runOnce()
    assert.equal(first.committed, 1, 'the long-token session commits instead of throwing')
    assert.equal(first.remaining, 1)
    const second = await indexer.runOnce()
    assert.equal(second.committed, 1, 'a following session still advances the batch')
    assert.equal(second.remaining, 0)
    assert.equal(second.markedReady, true)
    assert.deepEqual([...committed.keys()].sort(), ['a-long-ascii', 'b-long-cjk'])

    const asciiLexemes = committed.get('a-long-ascii').documents.flatMap((document) => parseLexemes(document.tokensLiteral))
    assert.ok(asciiLexemes.includes('a'.repeat(TSVECTOR_MAX_LEXEME_BYTES)))
    assert.ok(asciiLexemes.includes('needle'))
    assert.ok(asciiLexemes.every((lexeme) => Buffer.byteLength(lexeme, 'utf8') <= TSVECTOR_MAX_LEXEME_BYTES))

    const cjkLexemes = committed.get('b-long-cjk').documents.flatMap((document) => parseLexemes(document.tokensLiteral))
    const truncatedCjk = '中'.repeat(682) // 682 * 3 = 2046 bytes
    assert.ok(cjkLexemes.includes(truncatedCjk), `CJK token should truncate on a code-point boundary: ${cjkLexemes.slice(0, 1)}`)
    assert.ok(cjkLexemes.includes('needle'))
  } finally {
    oracle.close()
  }
})

test('commit failures log the failing batch session ids and wait for the scan interval', async () => {
  const oracle = new Fts5TokenOracle()
  const snapshots = new Map([['failing-session', {
    header: { id: 'failing-session', version: 4, createdAt: 1, cwd: '/tmp' },
    revision: 1,
    text: 'ordinary text',
  }]])
  const committed = new Map()
  const logs = []
  let attempts = 0
  let resolveLogged
  const logged = new Promise((resolve) => { resolveLogged = resolve })
  const indexer = new SessionSearchIndexer({
    storage: fakeStorage(snapshots, committed, {
      failCommit: () => {
        attempts += 1
        throw new Error('simulated commit failure')
      },
    }),
    oracle,
    listSessions: async () => [...snapshots.values()].map(({ header, revision }) => ({ header, revision })),
    coldLog: async (sessionId) => {
      const snapshot = snapshots.get(sessionId)
      return { header: snapshot.header, events: errorEvents(snapshot.text), inheritedEventCount: 0 }
    },
    config: { batchSessions: 20, scanIntervalMs: 500 },
    log: (message) => {
      logs.push(message)
      if (message.includes('simulated commit failure')) resolveLogged(message)
    },
  })

  try {
    indexer.start()
    const message = await withDeadline(logged, 2000, 'commit failure log')
    assert.ok(message.includes('commit failed for batch [failing-session]'), `log: ${message}`)
    assert.ok(message.includes('simulated commit failure'), `log: ${message}`)
    assert.equal(attempts, 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(attempts, 1, 'a failed pass must wait for scanIntervalMs instead of hot-looping')
    assert.equal(logs.length, 1, 'the failure is logged once per failed pass')
    await withDeadline(indexer.stop(), 1000, 'indexer.stop()')
  } finally {
    await withDeadline(indexer.stop(), 500, 'indexer.stop() cleanup').catch(() => {})
    oracle.close()
  }
})

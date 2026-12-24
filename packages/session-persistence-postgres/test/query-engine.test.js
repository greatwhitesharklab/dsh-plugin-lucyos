/**
 * Contract (PostgreSQL): the PG-native sessionQuery engine (#448) — the
 * fail-closed readiness gate, official search semantics (phrase adjacency,
 * ranking, filters, pagination, snippets, live precedence), cursor
 * generations, inline-sync freshness, live targets served during backfill,
 * and a differential run against the OFFICIAL `dsh-session-query-sqlite`
 * engine over the same persisted corpus (both engines tokenize through the
 * same SQLite build, so hits, ordering, and snippets must match exactly).
 * Skips without DSH_PG_PROTO_TEST_CONNECTION (scripts/provision-pg.sh).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  errorOf,
  mountOfficialTwin,
  mountQueryContext,
  requirePg,
  seedPersistedSession,
  uniqueSchema,
} from './query-helpers.js'

const CORPUS = [
  ['s-alpha', ['alpha beta needle alpha', 'closing thoughts needle']],
  ['s-repeat', ['needle needle needle needle']],
  ['s-cjk', ['自研 PG 会话搜索验证', 'needle 中文补充']],
  ['s-accent', ['café naïve needle']],
  ['s-hyphen', ['self-esteem needle variant']],
  ['s-num', ['v1.2.3 release needle 42', '192.168.1.1 gateway']],
  ['s-url', ['https://x.com/path?q=1 needle']],
  ['s-marker', ['punct !!! needle ??']],
]

/** Seed the corpus, run one full indexing pass, and assert readiness. */
async function seedAndReady(rig, corpus = CORPUS) {
  for (const [id, texts] of corpus) {
    await seedPersistedSession(rig.persistence, id, texts, { createdAt: 1_766_000_000_000 + corpus.findIndex(([seedId]) => seedId === id) })
  }
  const stats = await rig.engine._indexer.runOnce({ maxSessions: 100 })
  assert.equal(stats.markedReady, true, 'corpus backfill finished')
}

test('searches refuse fast while the initial backfill is running, then serve officially-shaped pages', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    for (const [id, texts] of CORPUS) {
      await seedPersistedSession(rig.persistence, id, texts)
    }
    // Gate: not-ready is an error, never a fabricated empty page.
    const error = await errorOf(rig.engine.searchSessions({ query: 'needle' }))
    assert.ok(error instanceof SessionQueryError, `expected SessionQueryError, got ${error}`)
    assert.equal(error.code, 'SESSION_QUERY_INDEX_FAILED')
    assert.match(error.message, /not ready/)
    assert.ok(error.message.includes(`0/${CORPUS.length}`), `progress in message: ${error.message}`)

    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    const page = await rig.engine.searchSessions({ query: 'needle' })
    // s-repeat has four matches; everyone else one → it must lead
    assert.equal(page.items[0].header.id, 's-repeat')
    assert.equal(page.items[0].bestMatch.snippet.includes('needle'), true)
    assert.equal(page.items[0].live, false)
    assert.equal(page.items[0].persisted, true)
    const ids = page.items.map((hit) => hit.header.id)
    assert.ok(ids.includes('s-alpha') && ids.includes('s-marker'), `ids: ${JSON.stringify(ids)}`)
    assert.ok(page.nextCursor === undefined, 'single page exhausted the corpus')
  } finally {
    await rig.close()
  }
})

test('phrase adjacency, filters, ranking, and snippets match the official provider semantics', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    await seedAndReady(rig)
    // 'alpha beta' is only adjacent inside s-alpha; s-marker contains both but apart? no — excluded entirely (no 'alpha')
    const phrase = await rig.engine.searchSessions({ query: 'alpha beta' })
    assert.deepEqual(phrase.items.map((hit) => hit.header.id), ['s-alpha'])
    // snippet is whitespace-normalized and bounded around the match
    assert.ok(phrase.items[0].bestMatch.snippet.includes('alpha beta'))
    assert.ok(!phrase.items[0].bestMatch.snippet.includes('\n'))

    // cross-session ordering: match_count DESC then document_length ASC
    const both = await rig.engine.searchSessions({ query: 'needle' })
    assert.equal(both.items[0].header.id, 's-repeat')

    // session filters: cwd
    await seedPersistedSession(rig.persistence, 's-cwd', ['needle elsewhere'], { cwd: '/unique-cwd' })
    await rig.engine._indexer.runOnce()
    const filtered = await rig.engine.searchSessions({
      query: 'needle',
      sessionFilters: [{ kind: 'cwd', values: ['/unique-cwd'] }],
    })
    assert.deepEqual(filtered.items.map((hit) => hit.header.id), ['s-cwd'])

    // event filters: only the first event of every session
    const seqFiltered = await rig.engine.searchSessions({
      query: 'needle',
      eventFilters: [{ kind: 'seq', to: 0 }],
    })
    for (const hit of seqFiltered.items) assert.equal(hit.bestMatch.seq, 0)

    // metadata text clauses are rejected before any storage work
    const textFilterError = await errorOf(rig.engine.searchSessions({
      query: 'needle',
      eventFilters: [{ kind: 'text', text: 'nope' }],
    }))
    assert.equal(textFilterError.code, 'SESSION_QUERY_INVALID_FILTER')
  } finally {
    await rig.close()
  }
})

test('live sessions win over their persisted rows and availability filters split the corpus', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const rig = await mountQueryContext({
    connection,
    schema,
    live: { 's-live': { texts: ['alpha live override needle'] } },
  })
  try {
    await seedPersistedSession(rig.persistence, 's-live', ['alpha persisted version needle'])
    await seedPersistedSession(rig.persistence, 's-other', ['alpha persisted needle'])
    await rig.engine._indexer.runOnce()
    const page = await rig.engine.searchSessions({ query: 'alpha' })
    const liveHit = page.items.find((hit) => hit.header.id === 's-live')
    const otherHit = page.items.find((hit) => hit.header.id === 's-other')
    assert.ok(liveHit && otherHit, `hits: ${JSON.stringify(page.items.map((hit) => hit.header.id))}`)
    assert.equal(liveHit.live, true)
    assert.equal(liveHit.bestMatch.snippet.includes('live override'), true, `live snippet: ${liveHit.bestMatch.snippet}`)
    assert.equal(otherHit.persisted, true)
    // availability: persisted keeps the other row AND the live copy — the
    // official semantics mark a live persisted session `persisted: true`; the
    // excluded thing is s-live's stale persisted *copy* (live-first), which
    // never surfaces at all
    const persistedOnly = await rig.engine.searchSessions({
      query: 'alpha',
      sessionFilters: [{ kind: 'availability', values: ['persisted'] }],
    })
    assert.deepEqual(persistedOnly.items.map((hit) => hit.header.id).sort(), ['s-live', 's-other'])
    assert.equal(persistedOnly.items.find((hit) => hit.header.id === 's-live').bestMatch.snippet.includes('live override'), true)
    // availability: live returns only the live copy
    const liveOnly = await rig.engine.searchSessions({
      query: 'alpha',
      sessionFilters: [{ kind: 'availability', values: ['live'] }],
    })
    assert.deepEqual(liveOnly.items.map((hit) => hit.header.id), ['s-live'])
    // searchEvents binds the live target header even while paging
    const events = await rig.engine.searchEvents({ sessionId: SessionId('s-live'), query: 'needle' })
    assert.equal(events.session.id, 's-live')
    assert.equal(events.items[0].snippet.includes('live override'), true)
  } finally {
    await rig.close()
  }
})

test('cursors page deterministically and go stale when the indexed corpus moves', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    await seedAndReady(rig)
    const page1 = await rig.engine.searchSessions({ query: 'needle', limit: 3 })
    assert.equal(page1.items.length, 3)
    assert.ok(page1.nextCursor !== undefined)
    const page2 = await rig.engine.searchSessions({ query: 'needle', limit: 3, cursor: page1.nextCursor })
    const seen = new Set([...page1.items, ...page2.items].map((hit) => hit.header.id))
    assert.equal(seen.size, page1.items.length + page2.items.length, 'pages must not overlap')
    // a wrong-scope cursor is rejected
    const wrongCursor = await errorOf(rig.engine.searchSessions({ query: 'different query', cursor: page1.nextCursor }))
    assert.equal(wrongCursor.code, 'SESSION_QUERY_INVALID_CURSOR')
    // appending to a session bumps the generation: the old cursor goes stale
    const handle = await rig.persistence.open('s-alpha', 'write')
    await handle.append([{
      type: 'turn/end', seq: 2, time: 1_766_000_000_002,
      data: { turn: 1, reason: { kind: 'error', error: { message: 'generation mover needle' } } },
    }])
    await handle.flush()
    await handle.close()
    // Search no longer synchronously rebuilds cold sessions (#466): the
    // background indexer pass commits the appended revision and bumps the
    // generation.
    await rig.engine._indexer.runOnce()
    const stale = await errorOf(rig.engine.searchSessions({ query: 'needle', limit: 3, cursor: page1.nextCursor }))
    assert.equal(stale.code, 'SESSION_QUERY_STALE_CURSOR')
    // and the indexed revision made the fresh event searchable
    const fresh = await rig.engine.searchSessions({ query: 'generation mover' })
    assert.deepEqual(fresh.items.map((hit) => hit.header.id), ['s-alpha'])
  } finally {
    await rig.close()
  }
})

test('live event-search targets stay servable during the initial backfill; indexed targets resolve headers', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({
    connection,
    schema: uniqueSchema(),
    live: { 'live-target': { texts: ['live needle during backfill'] } },
  })
  try {
    // No indexing pass yet: cross-session search refuses, live target works.
    const gateError = await errorOf(rig.engine.searchSessions({ query: 'needle' }))
    assert.equal(gateError.code, 'SESSION_QUERY_INDEX_FAILED')
    const liveEvents = await rig.engine.searchEvents({ sessionId: SessionId('live-target'), query: 'needle' })
    assert.equal(liveEvents.session.id, 'live-target')
    assert.equal(liveEvents.items[0].snippet.includes('during backfill'), true)
    // Indexed target: after readiness the header binds from the index.
    await seedPersistedSession(rig.persistence, 'indexed-target', ['persisted needle target'])
    await rig.engine._indexer.runOnce()
    const indexedEvents = await rig.engine.searchEvents({ sessionId: SessionId('indexed-target'), query: 'needle' })
    assert.equal(indexedEvents.session.id, 'indexed-target')
    assert.equal(indexedEvents.session.cwd, '/tmp/pg-query-test')
    const missing = await errorOf(rig.engine.searchEvents({ sessionId: SessionId('nope'), query: 'needle' }))
    assert.equal(missing.code, 'SESSION_QUERY_SESSION_NOT_FOUND')
  } finally {
    await rig.close()
  }
})

test('differential: identical requests return identical hits, ordering, and snippets as the official SQLite engine', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const rig = await mountQueryContext({ connection, schema })
  const twin = await mountOfficialTwin({ connection, schema })
  try {
    for (const [id, texts] of CORPUS) {
      await seedPersistedSession(rig.persistence, id, texts, { createdAt: 1_766_000_000_000 + CORPUS.findIndex(([seedId]) => seedId === id) })
    }
    await rig.engine._indexer.runOnce({ maxSessions: 100 })

    const requests = [
      { query: 'needle' },
      { query: 'alpha beta' },
      { query: 'needle needle' },
      { query: '会话搜索' },
      { query: 'cafe' },
      { query: 'self-esteem' },
      { query: 'v1.2.3' },
      { query: '192.168.1.1' },
      { query: 'needle', limit: 2 },
      { query: 'needle', sessionFilters: [{ kind: 'availability', values: ['persisted'] }] },
      { query: 'needle', eventFilters: [{ kind: 'type', values: ['user/message'] }] },
    ]
    for (const request of requests) {
      const ours = await rig.engine.searchSessions(request)
      const official = await twin.engine.searchSessions(request)
      assert.deepEqual(
        JSON.parse(JSON.stringify(ours.items)),
        JSON.parse(JSON.stringify(official.items)),
        `session search mismatch for ${JSON.stringify(request)}`)
      // pagination parity through one hop
      if (ours.nextCursor !== undefined) {
        assert.ok(official.nextCursor !== undefined, `official page exhausted where ours continues: ${JSON.stringify(request)}`)
        const ours2 = await rig.engine.searchSessions({ ...request, cursor: ours.nextCursor })
        const official2 = await twin.engine.searchSessions({ ...request, cursor: official.nextCursor })
        assert.deepEqual(
          JSON.parse(JSON.stringify(ours2.items)),
          JSON.parse(JSON.stringify(official2.items)),
          `second page mismatch for ${JSON.stringify(request)}`)
      }
    }
    for (const [id] of CORPUS) {
      const ours = await rig.engine.searchEvents({ sessionId: SessionId(id), query: 'needle' })
      const official = await twin.engine.searchEvents({ sessionId: SessionId(id), query: 'needle' })
      assert.deepEqual(
        JSON.parse(JSON.stringify({ session: ours.session, items: ours.items })),
        JSON.parse(JSON.stringify({ session: official.session, items: official.items })),
        `event search mismatch for ${id}`)
    }
  } finally {
    await rig.close().catch(() => {})
    await twin.close().catch(() => {})
  }
})

test('overlong search tokens are byte-bounded and still match indexed documents', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    const longAscii = 'a'.repeat(2500)
    const longCjk = '中'.repeat(1000)
    await seedPersistedSession(rig.persistence, 'long-token', [
      `${longAscii} needle`,
      `${longCjk} needle`,
    ])
    const stats = await rig.engine._indexer.runOnce()
    assert.equal(stats.markedReady, true)
    for (const query of [longAscii, longCjk]) {
      const page = await rig.engine.searchSessions({ query })
      assert.deepEqual(page.items.map((hit) => hit.header.id), ['long-token'], `query length ${query.length}`)
    }
  } finally {
    await rig.close()
  }
})

test('created-at/time filters compare epoch-millisecond bigints on the PG side (#494 P0)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    await seedPersistedSession(rig.persistence, 'date-in', ['dated needle inside'], { createdAt: 1_766_000_000_000 })
    await seedPersistedSession(rig.persistence, 'date-out', ['dated needle outside'], { createdAt: 1_799_000_000_000 })
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    // Before the fix these compiled to CAST(bigint AS INTEGER) and failed
    // with a raw "integer out of range" on every date-filtered search.
    const byCreated = await rig.engine.searchSessions({
      query: 'dated needle',
      sessionFilters: [{ kind: 'created-at', from: 1_765_999_000_000, to: 1_766_001_000_000 }],
    })
    assert.deepEqual(byCreated.items.map((hit) => hit.header.id), ['date-in'])
    // The event time filter narrows to the first event of both sessions
    // (both logs start at the same epoch base); correctness = no overflow
    // error plus a working inclusive bound.
    const byTime = await rig.engine.searchSessions({
      query: 'dated needle',
      eventFilters: [{ kind: 'time', to: 1_766_000_000_000 }],
    })
    assert.equal(byTime.items.length, 2)
    for (const hit of byTime.items) assert.equal(hit.bestMatch.seq, 0)
  } finally {
    await rig.close()
  }
})

test('candidate fetch is capped and deterministically newest-first (#494 P1-7)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema(), query: { maxCandidateDocuments: 1 } })
  try {
    await seedPersistedSession(rig.persistence, 'cap-old', ['cap needle one'])
    await seedPersistedSession(rig.persistence, 'cap-new', ['cap needle two'])
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    // One candidate row total: the deterministic ORDER BY (time DESC, then
    // session_id ASC) admits 'cap-new' only; recall past the cap is traded
    // for bounded memory instead of pulling the whole match set in.
    const capped = await rig.engine.searchSessions({ query: 'cap needle' })
    assert.deepEqual(capped.items.map((hit) => hit.header.id), ['cap-new'])
  } finally {
    await rig.close()
  }
})

test('a timed-out search cancels its in-flight operation, not just the caller (#494)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema(), query: { queryTimeoutMs: 150 } })
  try {
    await seedPersistedSession(rig.persistence, 'hang-source', ['timeout needle'])
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    let observedAborted = false
    const original = rig.engine._storage.candidateDocuments.bind(rig.engine._storage)
    rig.engine._storage.candidateDocuments = async (_tsq, _exclude, _sessionWhere, _eventWhere, opts = {}) => {
      return new Promise((resolve, reject) => {
        if (opts.signal === undefined) {
          reject(new Error('candidate fetch must carry the search cancellation signal'))
          return
        }
        opts.signal.addEventListener('abort', () => {
          observedAborted = true
          reject(new Error('cancelled-by-timeout'))
        }, { once: true })
      })
    }
    const timeoutError = await errorOf(rig.engine.searchSessions({ query: 'timeout needle' }))
    assert.equal(timeoutError?.code, 'SESSION_QUERY_ABORTED')
    assert.match(timeoutError.message, /timed out/)
    assert.equal(observedAborted, true, 'the internal timeout signal must reach the storage call')
    rig.engine._storage.candidateDocuments = original
    // The serialized gate was released: follow-up searches still serve.
    const next = await rig.engine.searchSessions({ query: 'timeout needle' })
    assert.deepEqual(next.items.map((hit) => hit.header.id), ['hang-source'])
  } finally {
    await rig.close()
  }
})

test('a persisted-but-unindexed event target reports index lag, not SESSION_NOT_FOUND (#494 P2)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({ connection, schema: uniqueSchema() })
  try {
    await seedPersistedSession(rig.persistence, 'indexed-early', ['early needle'])
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    // Materialized after readiness, background indexer has not caught up.
    await seedPersistedSession(rig.persistence, 'lagging-target', ['lagging needle'])
    const lag = await errorOf(rig.engine.searchEvents({ sessionId: SessionId('lagging-target'), query: 'needle' }))
    assert.equal(lag?.code, 'SESSION_QUERY_INDEX_FAILED')
    assert.match(lag.message, /not indexed yet/)
    // A truly unknown id still reports NOT_FOUND.
    const missing = await errorOf(rig.engine.searchEvents({ sessionId: SessionId('truly-missing'), query: 'needle' }))
    assert.equal(missing?.code, 'SESSION_QUERY_SESSION_NOT_FOUND')
  } finally {
    await rig.close()
  }
})

test('unchanged live documents are reused across searches instead of rebuilt (#494 P1-7)', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const rig = await mountQueryContext({
    connection,
    schema: uniqueSchema(),
    live: { 's-live': { texts: ['cache probe needle'] } },
  })
  try {
    await seedPersistedSession(rig.persistence, 's-cold', ['cold needle'])
    await rig.engine._indexer.runOnce({ maxSessions: 100 })
    await rig.engine.searchSessions({ query: 'needle' })
    const before = rig.engine._liveCache.get('s-live')?.documents
    assert.ok(before, 'the first search populated the live cache')
    await rig.engine.searchSessions({ query: 'needle' })
    assert.equal(rig.engine._liveCache.get('s-live').documents, before,
      'an unchanged live session must reuse its cached documents (no per-search deep clone + rebuild)')
    // Fresh content produces a fresh document set.
    rig.addLive('s-live', { texts: ['freshly minted cache probe'] })
    const fresh = await rig.engine.searchSessions({ query: 'freshly minted cache probe' })
    assert.deepEqual(fresh.items.map((hit) => hit.header.id), ['s-live'])
    assert.notEqual(rig.engine._liveCache.get('s-live').documents, before)
  } finally {
    await rig.close()
  }
})

/**
 * Contract (PostgreSQL): the derived search read model — schema lifecycle,
 * document replacement idempotency, generation accounting, candidate lookup
 * through the GIN index, and coverage (#448). Skips without
 * DSH_PG_PROTO_TEST_CONNECTION (scripts/provision-pg.sh).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { PgStore } from '../src/pool.js'
import { PgSearchIndexStorage } from '../src/search-index.js'
import { Fts5TokenOracle, sanitizeFtsText } from '../src/query/token-oracle.js'
import { quoteTsvectorLexeme } from '../src/indexer.js'
import { dropSchemaAndClose, requirePg, uniqueSchema } from './helpers.js'

test('search schema is idempotent and resets incompatible index versions', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const store = new PgStore({ connectionString: connection, schema, poolMax: 2 })
  const storage = new PgSearchIndexStorage(store, schema)
  try {
    await store.start()
    await storage.ensureSchema()
    await storage.ensureSchema() // idempotent
    const state = await storage.readState()
    assert.equal(state.status, 'backfilling')
    assert.equal(state.generation, 0)

    // seed one session + docs, then force an incompatible index version
    await store.query(
      `INSERT INTO ${schema}.pgsp_session (id, version, header, materialized) VALUES ($1, $2, $3, TRUE)`,
      ['s1', 4, JSON.stringify({ version: 4, id: 's1', createdAt: 1, isSeeded: false })])
    const raw = new pg.Pool({ connectionString: connection, max: 1 })
    await raw.query(`UPDATE ${schema}.pgsp_search_state SET index_version = 0`)
    await raw.end()
    await storage.ensureSchema()
    const reset = await storage.readState()
    assert.equal(reset.indexVersion, 1)
    assert.equal(reset.status, 'backfilling')
    assert.equal(reset.generation, 0)
    const coverage = await storage.readCoverage()
    assert.deepEqual(coverage, { totalSessions: 1, indexedSessions: 0 })
  } finally {
    const client = await store.connectExclusive('cleanup')
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    client.release()
    await store.end()
  }
})

test('commitBatch replaces documents idempotently and tracks generation', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const store = new PgStore({ connectionString: connection, schema, poolMax: 2 })
  const storage = new PgSearchIndexStorage(store, schema)
  const oracle = new Fts5TokenOracle()
  try {
    await store.start()
    await storage.ensureSchema()
    await store.query(
      `INSERT INTO ${schema}.pgsp_session (id, version, header, materialized) VALUES ($1, $2, $3, TRUE)`,
      ['s1', 4, JSON.stringify({ version: 4, id: 's1', createdAt: 42, isSeeded: false })])

    const entry = await buildEntry(oracle, {
      sessionId: 's1',
      revision: '1',
      header: { version: 4, id: 's1', createdAt: 42, isSeeded: false },
      texts: ['alpha beta needle', 'needle only here'],
    })
    await store.transaction((client) => storage.commitBatch(client, [entry]))
    const afterFirst = await storage.readState()
    assert.equal(afterFirst.generation, 1)

    // same revision committed again (crash-replay): rows identical, no dupes;
    // the batch commit still advances the generation (a write happened)
    await store.transaction((client) => storage.commitBatch(client, [entry]))
    const docs = await store.query(`SELECT seq, text FROM ${schema}.pgsp_search_doc WHERE session_id = 's1' ORDER BY seq`)
    assert.deepEqual(docs.rows.map((row) => row.text), ['alpha beta needle', 'needle only here'])
    assert.equal((await storage.readCoverage()).indexedSessions, 1)

    // a revision change replaces the whole session's documents
    const replacement = await buildEntry(oracle, {
      sessionId: 's1',
      revision: '2',
      header: { version: 4, id: 's1', createdAt: 42, isSeeded: false },
      texts: ['completely different text'],
    })
    await store.transaction((client) => storage.commitBatch(client, [replacement]))
    const replaced = await store.query(`SELECT text FROM ${schema}.pgsp_search_doc WHERE session_id = 's1'`)
    assert.deepEqual(replaced.rows.map((row) => row.text), ['completely different text'])
    const header = await storage.indexedHeader('s1')
    assert.equal(header.revision, '2')
    assert.equal(header.createdAt, 42)
    assert.equal(header.isSeeded === undefined || header.seedLength === null, true)
    assert.equal((await storage.readState()).generation, 3)
  } finally {
    oracle.close()
    const client = await store.connectExclusive('cleanup')
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    client.release()
    await store.end()
  }
})

test('candidateDocuments serves GIN-backed AND-of-tokens candidates with exclusions and filters', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const store = new PgStore({ connectionString: connection, schema, poolMax: 2 })
  const storage = new PgSearchIndexStorage(store, schema)
  const oracle = new Fts5TokenOracle()
  try {
    await store.start()
    await storage.ensureSchema()
    const headers = {
      s1: { version: 4, id: 's1', createdAt: 1, isSeeded: false },
      s2: { version: 4, id: 's2', createdAt: 2, isSeeded: false, cwd: '/other' },
      s3: { version: 4, id: 's3', createdAt: 3, isSeeded: false },
    }
    for (const [id, header] of Object.entries(headers)) {
      await store.query(
        `INSERT INTO ${schema}.pgsp_session (id, version, header, materialized) VALUES ($1, $2, $3, TRUE)`,
        [id, 4, JSON.stringify(header)])
    }
    const entries = [
      await buildEntry(oracle, { sessionId: 's1', revision: '1', header: headers.s1, texts: ['alpha beta needle', 'unrelated words'] }),
      await buildEntry(oracle, { sessionId: 's2', revision: '1', header: headers.s2, texts: ['alpha beta'] }),
      await buildEntry(oracle, { sessionId: 's3', revision: '1', header: headers.s3, texts: ['beta only'] }),
    ]
    await store.transaction((client) => storage.commitBatch(client, entries))

    // AND-of-tokens: the candidate query demands EVERY token, so only s1 and
    // s2 (which contain both alpha and beta) qualify; the in-memory stage then
    // enforces phrase adjacency over this superset.
    const both = await storage.candidateDocuments(`'alpha' & 'beta'`, [], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(both.map((row) => row.sessionId).sort(), ['s1', 's2'])
    const single = await storage.candidateDocuments(`'beta'`, [], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(single.map((row) => row.sessionId).sort(), ['s1', 's2', 's3'])
    // live exclusion: s1/s2 are live, so their indexed docs never surface;
    // s3 remains but lacks 'alpha', so the AND query returns nothing
    const excluded = await storage.candidateDocuments(`'alpha' & 'beta'`, ['s1', 's2'], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(excluded.map((row) => row.sessionId), [])
    const excludedSingle = await storage.candidateDocuments(`'beta'`, ['s2'], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(excludedSingle.map((row) => row.sessionId).sort(), ['s1', 's3'])
    // session filter pushdown (cwd) + event filter pushdown (type)
    const filtered = await storage.candidateDocuments(
      `'alpha' & 'beta'`,
      [],
      { sql: 'i.cwd IS NOT NULL', params: [] },
      { sql: 'd.seq = 0', params: [] })
    assert.deepEqual(filtered.map((row) => row.sessionId), ['s2'])
    // the CJK run is one exact token
    await store.transaction(async (client) => storage.commitBatch(client, [await buildEntry(oracle, {
      sessionId: 's2', revision: '2', header: headers.s2, texts: ['会话搜索验证'],
    })]))
    const cjk = await storage.candidateDocuments(`'会话搜索验证'`, [], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(cjk.map((row) => row.sessionId), ['s2'])
    // empty tsquery matches nothing
    const none = await storage.candidateDocuments(`'zzznope'`, [], { sql: '', params: [] }, { sql: '', params: [] })
    assert.deepEqual(none, [])
    // (#494 P1-7) bounded deterministic fetch: LIMIT with newest-first order
    // and a stable session-id tie-break keeps capped pages coherent.
    const capped = await storage.candidateDocuments(`'alpha' & 'beta'`, [], { sql: '', params: [] }, { sql: '', params: [] }, { limit: 1 })
    assert.deepEqual(capped.map((row) => row.sessionId), ['s1'])
    assert.equal(capped[0].seq, 0)
  } finally {
    oracle.close()
    const client = await store.connectExclusive('cleanup')
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    client.release()
    await store.end()
  }
})

test('error checkpoints count as covered and store the failure evidence', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const store = new PgStore({ connectionString: connection, schema, poolMax: 2 })
  const storage = new PgSearchIndexStorage(store, schema)
  try {
    await store.start()
    await storage.ensureSchema()
    await store.query(
      `INSERT INTO ${schema}.pgsp_session (id, version, header, materialized) VALUES ('s9', 4, $1, TRUE)`,
      [JSON.stringify({ version: 4, id: 's9', createdAt: 9, isSeeded: false })])
    await store.transaction((client) => storage.commitBatch(client, [{
      sessionId: 's9',
      revision: '3',
      header: { version: 4, id: 's9', createdAt: 9, isSeeded: false },
      documents: [],
      error: 'invalid session surface: boom',
    }]))
    const indexed = await storage.listIndexedRevisions()
    assert.deepEqual(indexed, [{ sessionId: 's9', revision: '3', error: 'invalid session surface: boom' }])
    assert.equal((await storage.readCoverage()).indexedSessions, 1)
    const header = await storage.indexedHeader('s9')
    assert.equal(header.revision, '3')
  } finally {
    const client = await store.connectExclusive('cleanup')
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    client.release()
    await store.end()
  }
})

/** Build a storage batch entry the way the indexer does. */
async function buildEntry(oracle, { sessionId, revision, header, texts }) {
  const documents = []
  for (const [index, text] of texts.entries()) {
    const sanitized = sanitizeFtsText(text)
    const tokens = await oracle.tokens(sanitized)
    documents.push({ seq: index, type: 'user/message', time: 1000 + index, surface: 'current', text: sanitized, tokensLiteral: tokens.map(quoteTsvectorLexeme).join(' ') })
  }
  return { sessionId, revision, header, documents }
}

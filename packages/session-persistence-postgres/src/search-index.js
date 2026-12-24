/**
 * SQL operations for the disposable full-text search read model (#448).
 *
 * One place for every search-index statement, mirroring the role of
 * storage.js for the persistence tables. Writers (the background indexer and
 * the engine's bounded query-time sync) serialize through a dedicated
 * transaction-level advisory lock — cold session reads happen outside the
 * lock, then the commit transaction re-verifies each session's stored
 * revision before replacing its documents, so a session appended mid-read is
 * deferred to the next scan instead of being committed stale.
 */

import { PgStore } from './pool.js'
import { assertSchemaIdentifier, SEARCH_INDEX_VERSION } from './schema.js'

/**
 * Advisory lock family for search-index maintenance. Two-key form
 * `pg_advisory_xact_lock(K1, K2)`; collisions across families only ever add
 * mutual exclusion (fail-closed), never shared writes.
 */
const SEARCH_ADVISORY_FAMILY = 0x514654_53 % 2_147_483_647

/** 32-bit FNV-1a over a lock name, forced into positive int4 range. */
function searchAdvisoryKey(name) {
  let hash = 0x811c9dc5
  const text = String(name)
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash & 0x7fffffff
}

/** Row insert chunk for batched document inserts. */
const INSERT_CHUNK = 400

/** Storage operations for the search read model, bound to one store and schema. */
export class PgSearchIndexStorage {
  /**
   * @param {import('./pool.js').PgStore} store - pooled store (may be the same store as persistence or the query side's own).
   * @param {string} schema - validated schema identifier.
   */
  constructor(store, schema) {
    assertSchemaIdentifier(schema)
    this.store = store
    this.schema = schema
  }

  /** Schema-qualified search table name. */
  q(table) {
    return `${this.schema}.pgsp_${table}`
  }

  /** Create the derived tables when missing and reset an incompatible layout. Idempotent. */
  async ensureSchema() {
    const { searchSchemaStatements } = await import('./schema.js')
    await this.store.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [SEARCH_ADVISORY_FAMILY, searchAdvisoryKey('search-schema')])
      for (const statement of searchSchemaStatements(this.schema)) {
        await client.query(statement)
      }
    })
  }

  /** Read the singleton state row (`undefined` before the schema exists). */
  async readState() {
    const result = await this.store.query(
      `SELECT status, generation, index_version FROM ${this.q('search_state')} WHERE singleton = 1`)
    if (result.rows.length === 0) return undefined
    return this.#parseStateRow(result.rows[0])
  }

  /** Read the singleton state row on a transaction client (indexer commits). */
  async readStateVia(client) {
    const result = await client.query(
      `SELECT status, generation, index_version FROM ${this.q('search_state')} WHERE singleton = 1`)
    if (result.rows.length === 0) return undefined
    return this.#parseStateRow(result.rows[0])
  }

  #parseStateRow(row) {
    return {
      status: row.status,
      generation: PgStore.asCount(row.generation),
      indexVersion: PgStore.asCount(row.index_version),
    }
  }

  /**
   * Corpus coverage: materialized session totals vs indexed coverage, so the
   * readiness gate never reports ready while sessions are still unindexed.
   * Active live sessions may be excluded: their documents are served from
   * memory (live-first) and their revisions are intentionally not indexed.
   * @param {Iterable<string>} [excludeSessionIds] - session ids excluded from both totals.
   */
  async readCoverage(excludeSessionIds = []) {
    const excluded = [...excludeSessionIds].map(String)
    const result = await this.store.query(`
      SELECT
        (SELECT count(*) FROM ${this.q('session')}
          WHERE materialized AND NOT (id = ANY($1::text[]))) AS total_sessions,
        (SELECT count(*) FROM ${this.q('search_index')} i
           JOIN ${this.q('session')} s ON s.id = i.session_id AND s.materialized
          WHERE NOT (i.session_id = ANY($1::text[]))) AS indexed_sessions`, [excluded])
    const row = result.rows[0]
    return {
      totalSessions: PgStore.asCount(row.total_sessions),
      indexedSessions: PgStore.asCount(row.indexed_sessions),
    }
  }

  /** Transition the singleton to `ready` (first full pass completed). */
  async markReady(client) {
    await client.query(
      `UPDATE ${this.q('search_state')} SET status = 'ready' WHERE singleton = 1 AND status <> 'ready'`)
  }

  /** Set the singleton back to `backfilling` (used by explicit resets). */
  async markBackfilling(client) {
    await client.query(
      `UPDATE ${this.q('search_state')} SET status = 'backfilling' WHERE singleton = 1`)
  }

  /**
   * All indexed (session_id, revision) pairs — the diff side of the indexer.
   * `error` rows are included: they count as covered for readiness and are
   * retried only when their revision changes.
   */
  async listIndexedRevisions() {
    const result = await this.store.query(
      `SELECT session_id, revision, error FROM ${this.q('search_index')}`)
    return result.rows.map((row) => ({
      sessionId: row.session_id,
      revision: row.revision,
      error: row.error ?? null,
    }))
  }

  /** Current stored revisions of specific sessions, for the in-transaction recheck. */
  async readStoredRevisions(client, sessionIds) {
    if (sessionIds.length === 0) return new Map()
    const result = await client.query(
      `SELECT id, revision FROM ${this.q('session')} WHERE id = ANY($1::text[])`,
      [sessionIds])
    return new Map(result.rows.map((row) => [row.id, String(row.revision)]))
  }

  /**
   * Commit one indexer batch inside the caller's transaction, which must
   * already hold the search advisory lock: replace each session's documents,
   * upsert its checkpoint row (revision + header metadata), record a
   * fail-soft error row on failure, bump the global generation, and flip the
   * status to `ready` when asked. Sessions are (id, revision, header,
   * documents) or (id, revision, error) tuples.
   * @param {import('pg').PoolClient} client - transaction client.
   * @param {Array<object>} sessions - committed batch entries.
   */
  async commitBatch(client, sessions, { markReady = false } = {}) {
    for (const entry of sessions) {
      await this.#replaceSession(client, entry)
    }
    if (sessions.length > 0 || markReady) {
      await client.query(
        `UPDATE ${this.q('search_state')} SET generation = generation + 1 WHERE singleton = 1`)
    }
    if (markReady) await this.markReady(client)
  }

  /**
   * Replace one session's documents and checkpoint row. `entry.documents`
   * rows carry {seq, type, time, surface, text, tokensLiteral}; when
   * `entry.error` is set the documents list must be empty and only the
   * checkpoint (with the error text) is written.
   */
  async #replaceSession(client, entry) {
    await client.query(`DELETE FROM ${this.q('search_doc')} WHERE session_id = $1`, [entry.sessionId])
    const documents = entry.documents ?? []
    for (let start = 0; start < documents.length; start += INSERT_CHUNK) {
      const chunk = documents.slice(start, start + INSERT_CHUNK)
      const params = [entry.sessionId]
      const rows = chunk.map((document, index) => {
        const base = 2 + index * 6
        params.push(document.seq, document.type, document.time, document.surface, document.text, document.tokensLiteral)
        return `($1, $${base}::bigint, $${base + 1}, $${base + 2}::bigint, $${base + 3}, $${base + 4}, $${base + 5}::tsvector)`
      })
      await client.query(
        `INSERT INTO ${this.q('search_doc')} (session_id, seq, type, time, surface, text, tokens)
         VALUES ${rows.join(',')}`,
        params)
    }
    const header = entry.header
    if (header === undefined) {
      // Session vanished mid-flight: the checkpoint row must not outlive it.
      await client.query(`DELETE FROM ${this.q('search_index')} WHERE session_id = $1`, [entry.sessionId])
      return
    }
    await client.query(`
      INSERT INTO ${this.q('search_index')}
        (session_id, revision, doc_count, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, error, indexed_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
      ON CONFLICT (session_id) DO UPDATE SET
        revision = EXCLUDED.revision,
        doc_count = EXCLUDED.doc_count,
        version = EXCLUDED.version,
        created_at = EXCLUDED.created_at,
        cwd = EXCLUDED.cwd,
        parent_session = EXCLUDED.parent_session,
        seed_length = EXCLUDED.seed_length,
        delegation_depth = EXCLUDED.delegation_depth,
        agent_preset = EXCLUDED.agent_preset,
        error = EXCLUDED.error,
        indexed_at = now()`,
      [
        entry.sessionId,
        entry.revision,
        documents.length,
        header.version,
        header.createdAt,
        header.cwd ?? null,
        header.parentSession ?? null,
        header.isSeeded === true ? (entry.inheritedEventCount ?? 0) : null,
        header.delegationDepth ?? null,
        header.agentPreset ?? null,
        entry.error ?? null,
      ])
  }

  /** Drop checkpoint rows and documents for sessions that no longer exist. */
  async deleteSessions(client, sessionIds) {
    if (sessionIds.length === 0) return
    await client.query(`DELETE FROM ${this.q('search_index')} WHERE session_id = ANY($1::text[])`, [sessionIds])
    await client.query(`DELETE FROM ${this.q('search_doc')} WHERE session_id = ANY($1::text[])`, [sessionIds])
  }

  /**
   * Fetch candidate documents for one query's tsquery. Live sessions are
   * excluded by id (their documents are derived in memory at query time);
   * caller-compiled session/event filter fragments (referencing `i.` and
   * `d.` aliases) narrow the result before it reaches the verification stage.
   * The fetch is bounded (`limit`, default {@linkcode CANDIDATE_FETCH_LIMIT})
   * and deterministic (newest first, stable tie-break), so a huge corpus
   * degrades recall past the cap instead of pulling the whole match set into
   * memory (#494 P1-7). `signal` cancels the in-flight PG query.
   * @param {string} tsQueryLiteral - safely quoted tsquery text ('a' & 'b').
   * @param {string[]} excludeSessionIds - live session ids to exclude.
   * @param {{sql: string, params: string[]}} sessionWhere - filter fragment over `i.` columns.
   * @param {{sql: string, params: string[]}} eventWhere - filter fragment over `d.` columns.
   * @param {object} [options]
   * @param {number} [options.limit] - candidate row ceiling.
   * @param {AbortSignal} [options.signal] - cancels the PG query.
   */
  async candidateDocuments(tsQueryLiteral, excludeSessionIds, sessionWhere, eventWhere, { limit = CANDIDATE_FETCH_LIMIT, signal } = {}) {
    const clauses = ['d.tokens @@ $1::tsquery']
    const params = [tsQueryLiteral]
    let next = 2
    if (excludeSessionIds.length > 0) {
      clauses.push(`d.session_id <> ALL($${next}::text[])`)
      params.push(excludeSessionIds)
      next += 1
    }
    if (sessionWhere.sql.length > 0) {
      clauses.push(sessionWhere.sql.replaceAll(/\$(\d+)/g, (_match, index) => `$${Number(index) + next - 1}`))
      params.push(...sessionWhere.params)
      next += sessionWhere.params.length
    }
    if (eventWhere.sql.length > 0) {
      clauses.push(eventWhere.sql.replaceAll(/\$(\d+)/g, (_match, index) => `$${Number(index) + next - 1}`))
      params.push(...eventWhere.params)
      next += eventWhere.params.length
    }
    params.push(Math.max(1, limit))
    const result = await this.store.queryWithSignal(`
      SELECT d.session_id, d.seq, d.type, d.time, d.surface, d.text,
             i.version, i.created_at, i.cwd, i.parent_session, i.seed_length,
             i.delegation_depth, i.agent_preset
      FROM ${this.q('search_doc')} d
      JOIN ${this.q('search_index')} i ON i.session_id = d.session_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY d.time DESC, d.session_id ASC, d.seq DESC
      LIMIT $${next}`, params, signal)
    return result.rows.map((row) => ({
      sessionId: row.session_id,
      seq: PgStore.asCount(row.seq),
      type: row.type,
      time: PgStore.asCount(row.time),
      surface: row.surface,
      text: row.text,
      version: row.version,
      createdAt: PgStore.asCount(row.created_at),
      cwd: row.cwd,
      parentSession: row.parent_session,
      seedLength: row.seed_length === null ? null : PgStore.asCount(row.seed_length),
      delegationDepth: row.delegation_depth === null ? null : PgStore.asCount(row.delegation_depth),
      agentPreset: row.agent_preset,
    }))
  }

  /** Header of one indexed session (cursor binding + event-search target). */
  async indexedHeader(sessionId) {
    const result = await this.store.query(
      `SELECT i.version, i.created_at, i.cwd, i.parent_session, i.seed_length,
              i.delegation_depth, i.agent_preset, i.revision, s.materialized
       FROM ${this.q('search_index')} i
       JOIN ${this.q('session')} s ON s.id = i.session_id
       WHERE i.session_id = $1`, [sessionId])
    const row = result.rows[0]
    if (row === undefined || row.materialized !== true) return undefined
    return {
      version: row.version,
      createdAt: PgStore.asCount(row.created_at),
      cwd: row.cwd,
      parentSession: row.parent_session,
      seedLength: row.seed_length === null ? null : PgStore.asCount(row.seed_length),
      delegationDepth: row.delegation_depth === null ? null : PgStore.asCount(row.delegation_depth),
      agentPreset: row.agent_preset,
      revision: row.revision,
    }
  }

  /** Drop the derived search tables (used by tests; the schema itself stays). */
  async dropSearchTables(client) {
    await client.query(`DROP TABLE IF EXISTS ${this.q('search_doc')}, ${this.q('search_index')}, ${this.q('search_state')} CASCADE`)
  }
}

/** Deterministic newest-first candidate cap shared with the engine config default. */
const CANDIDATE_FETCH_LIMIT = 2000

export { SEARCH_ADVISORY_FAMILY, searchAdvisoryKey, SEARCH_INDEX_VERSION, CANDIDATE_FETCH_LIMIT }

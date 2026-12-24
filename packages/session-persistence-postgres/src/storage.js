/**
 * SQL operations for the PostgreSQL session persistence provider. One place
 * for every statement, so the service and handle modules stay domain-level.
 *
 * Concurrency model: every append runs inside one transaction that row-locks
 * the session header (`SELECT … FOR UPDATE`), re-verifies the ownership token,
 * gates the batch on the stored next-seq (contiguity), and inserts the batch
 * atomically — Postgres transactions make a physical torn tail impossible, so
 * the write path has nothing to truncate and recovery only sees committed
 * batches.
 */

import { SessionPersistenceRevision, assertContiguous, assertStoredId, assertVersion,
  SessionOwnershipLostError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { PgStore } from './pool.js'
import { yieldToEventLoop } from './storage-helpers.js'

const INSERT_CHUNK = 400
/** Event pages per read query: bounded decode work, then an event-loop yield (#451). */
const READ_PAGE_EVENTS = 256

/** Storage operations bound to one store and schema. */
export class PgSessionStorage {
  /**
   * @param {import('./pool.js').PgStore} store - pooled store.
   * @param {string} schema - validated schema identifier.
   */
  constructor(store, schema) {
    this.store = store
    this.schema = schema
  }

  /** Schema-qualified table name. */
  q(table) {
    return `${this.schema}.pgsp_${table}`
  }

  /** Parse one `pgsp_session` row into provider shape (BIGINTs hydrated, header JSON text parsed). */
  #parseSessionRow(row) {
    return {
      id: row.id,
      version: row.version,
      header: typeof row.header === 'string' ? JSON.parse(row.header) : row.header,
      inheritedEventCount: PgStore.asCount(row.inherited_event_count),
      nextSeq: PgStore.asCount(row.next_seq),
      revision: PgStore.asCount(row.revision),
      materialized: row.materialized === true,
    }
  }

  /**
   * Read one session row, optionally including this process's unmaterialized
   * creations. Other processes only ever see materialized sessions.
   */
  async sessionRow(id, { includeUnmaterialized = false } = {}) {
    const result = await this.store.query(
      `SELECT id, version, header, inherited_event_count, next_seq, revision, materialized
       FROM ${this.q('session')} WHERE id = $1`, [id])
    if (result.rows.length === 0) return undefined
    const row = this.#parseSessionRow(result.rows[0])
    if (!row.materialized && !includeUnmaterialized) return undefined
    return row
  }

  /** All materialized session rows, id order. */
  async listRows() {
    const result = await this.store.query(
      `SELECT id, version, header, inherited_event_count, next_seq, revision, materialized
       FROM ${this.q('session')} WHERE materialized ORDER BY id`)
    return result.rows.map(row => this.#parseSessionRow(row))
  }

  /** Snapshot for stat/list; `formatStatus` is derivable from the row itself. */
  snapshotFromRow(row) {
    return {
      header: row.header,
      revision: SessionPersistenceRevision(String(row.revision)),
      eventCount: row.nextSeq,
      formatStatus: row.version === SESSION_FORMAT_VERSION ? 'current' : 'migration-required',
    }
  }

  /** Validate a stored header before any body access (version gate). */
  checkHeader(id, header) {
    assertStoredId(id, header)
    assertVersion(header)
  }

  /**
   * Insert a plain (non-fork) session row inside `client`'s transaction.
   * The row starts unmaterialized; first append or flush materializes it.
   */
  async insertPlainSession(client, header, inheritedEventCount) {
    await client.query(
      `INSERT INTO ${this.q('session')} (id, version, header, inherited_event_count)
       VALUES ($1, $2, $3, $4)`,
      [header.id, header.version, JSON.stringify(header), inheritedEventCount])
  }

  /**
   * Copying fork: insert the child row plus its complete copied history
   * (parent prefix, inherited marker, child events) in one transaction. A
   * copying backend needs no parent row: the caller-supplied history is the
   * whole truth, and later parent appends cannot change the child.
   * @returns the child's stored next-seq.
   */
  async insertForkSession(client, header, inheritedEventCount, events) {
    await this.insertPlainSession(client, header, inheritedEventCount)
    if (events.length === 0) {
      await client.query(
        `UPDATE ${this.q('session')} SET materialized = TRUE WHERE id = $1`, [header.id])
      return 0
    }
    const segment = await client.query(
      `INSERT INTO ${this.q('segment')} (session_id, start_seq, end_seq, event_count)
       VALUES ($1, $2, $3, $4) RETURNING segment_no`,
      [header.id, 0, events.length, events.length])
    await this.#insertEvents(client, header.id, segment.rows[0].segment_no, events)
    await client.query(
      `UPDATE ${this.q('session')}
       SET next_seq = $2, materialized = TRUE, revision = revision + 1, updated_at = now()
       WHERE id = $1`, [header.id, events.length])
    return events.length
  }

  /** Multi-row event insert, chunked to bound statement size. */
  async #insertEvents(client, sessionId, segmentNo, events) {
    for (let start = 0; start < events.length; start += INSERT_CHUNK) {
      const chunk = events.slice(start, start + INSERT_CHUNK)
      const values = []
      const params = [sessionId, segmentNo]
      const rows = chunk.map((event, index) => {
        const seqParam = 3 + index * 2
        params.push(event.seq, JSON.stringify(event))
        values.push(`($1, $${seqParam}, $2, $${seqParam + 1})`)
        return values[values.length - 1]
      })
      await client.query(
        `INSERT INTO ${this.q('event')} (session_id, seq, segment_no, payload) VALUES ${rows.join(',')}`,
        params)
    }
  }

  /**
   * Append one batch transactionally: header row lock, ownership re-verify,
   * contiguity gate against the stored next-seq, atomic insert + gate update.
   * @returns the new stored next-seq.
   */
  async appendBatch(client, id, ownerToken, batch) {
    const locked = await client.query(
      `SELECT next_seq FROM ${this.q('session')} WHERE id = $1 FOR UPDATE`, [id])
    if (locked.rows.length === 0) throw new SessionPersistenceNotFoundError(id)
    const nextSeq = PgStore.asCount(locked.rows[0].next_seq)
    await this.verifyOwnership(client, id, ownerToken)
    assertContiguous(id, batch, nextSeq)
    const segment = await client.query(
      `INSERT INTO ${this.q('segment')} (session_id, start_seq, end_seq, event_count)
       VALUES ($1, $2, $3, $4) RETURNING segment_no`,
      [id, nextSeq, nextSeq + batch.length, batch.length])
    await this.#insertEvents(client, id, segment.rows[0].segment_no, batch)
    await client.query(
      `UPDATE ${this.q('session')}
       SET next_seq = $2, materialized = TRUE, revision = revision + 1, updated_at = now()
       WHERE id = $1`, [id, nextSeq + batch.length])
    return nextSeq + batch.length
  }

  /**
   * Flush barrier: materialize-if-needed. The revision moves only when this
   * flush is itself the materialization (the visibility change an observer
   * can see): every append batch already bumps the revision, and an identical
   * revision promises an unchanged log — so a no-op flush of an already
   * materialized session must not make cold-read caches and the search
   * indexer believe the session changed and re-read it in full (#451).
   * Ownership re-verified.
   */
  async materialize(client, id, ownerToken) {
    const locked = await client.query(
      `SELECT id FROM ${this.q('session')} WHERE id = $1 FOR UPDATE`, [id])
    if (locked.rows.length === 0) throw new SessionPersistenceNotFoundError(id)
    await this.verifyOwnership(client, id, ownerToken)
    await client.query(
      `UPDATE ${this.q('session')}
       SET materialized = TRUE,
           revision = CASE WHEN materialized THEN revision ELSE revision + 1 END,
           updated_at = now()
       WHERE id = $1`, [id])
  }

  /**
   * Read a contiguous slice of the stored log (payload is JSON text; parsed
   * back to event objects). The slice is fetched in `READ_PAGE_EVENTS` pages
   * with an event-loop yield between pages, bounding the synchronous decode
   * work per turn; the returned slice is exactly `seq >= offset` in seq
   * order, capped at `length` — identical to the previous single-query read.
   * Each page's first seq is checked against the cursor: a gap means the
   * storage invariant was violated out-of-band, and this read fails loudly
   * instead of silently skipping events (#494 P2).
   */
  async readEvents(id, offset, length) {
    const events = []
    let cursor = offset
    for (;;) {
      const limit = Math.min(READ_PAGE_EVENTS, length - events.length)
      if (limit <= 0) return events
      const result = await this.store.query(
        `SELECT seq, payload FROM ${this.q('event')}
         WHERE session_id = $1 AND seq >= $2 ORDER BY seq ASC LIMIT $3`,
        [id, cursor, limit])
      const page = result.rows.map(row => JSON.parse(row.payload))
      result.rows.forEach((row, index) => {
        const seq = PgStore.asCount(row.seq)
        if (seq !== cursor + index) {
          throw new Error(
            `PostgreSQL persistence: event log for "${id}" has a seq gap at ${cursor + index} ` +
            `(found ${seq}); refusing to return a discontinuous slice`)
        }
      })
      for (const event of page) events.push(event)
      if (page.length < limit || events.length >= length) return events
      // Advance past the last returned row by the ordering key itself, so the
      // cursor is authoritative even if a corrupted payload disagrees.
      cursor = PgStore.asCount(result.rows[result.rows.length - 1].seq) + 1
      await yieldToEventLoop()
    }
  }

  /**
   * Run `fn(client)` inside one store transaction; exported for the handle's
   * window persist path so all writes share the same transactional shape.
   */
  storeTransaction(operation) {
    return this.store.transaction(operation)
  }

  /** Try to acquire a session advisory claim on a caller-supplied client. */
  async tryAdvisoryLock(client, id) {
    return this.store.tryAdvisoryLock(client, id)
  }

  /** Release a session advisory claim on the acquiring client. */
  async advisoryUnlock(client, id) {
    return this.store.advisoryUnlock(client, id)
  }

  /**
   * Record write ownership for a session whose advisory claim this process
   * already holds on the shared lock keeper. A row left by a crashed holder
   * (whose keeper connection is gone, freeing the key) is replaced atomically.
   * The session row is locked first so an ownership transfer serializes with
   * every mutation's `SELECT ... FOR UPDATE` + token verification: a write
   * either commits entirely under the old token or observes the new one and
   * fails loudly.
   */
  async claimOwnership(client, id, ownerToken) {
    const locked = await client.query(
      `SELECT id FROM ${this.q('session')} WHERE id = $1 FOR UPDATE`, [id])
    if (locked.rows.length === 0) throw new SessionPersistenceNotFoundError(id)
    await client.query(
      `INSERT INTO ${this.q('ownership')} (session_id, owner_token)
       VALUES ($1, $2)
       ON CONFLICT (session_id) DO UPDATE SET owner_token = EXCLUDED.owner_token, acquired_at = now()`,
      [id, ownerToken])
  }

  /** Verify the ownership row still names `ownerToken`; else ownership is gone. */
  async verifyOwnership(client, id, ownerToken) {
    const result = await client.query(
      `SELECT owner_token FROM ${this.q('ownership')} WHERE session_id = $1`, [id])
    const token = result.rows[0]?.owner_token
    if (token !== ownerToken) throw new SessionOwnershipLostError(id)
  }

  /** Release ownership; returns false when the row no longer names us. */
  async releaseOwnership(client, id, ownerToken) {
    const result = await client.query(
      `DELETE FROM ${this.q('ownership')} WHERE session_id = $1 AND owner_token = $2`,
      [id, ownerToken])
    return result.rowCount === 1
  }

  /**
   * Close-path release for a write handle. When the session was never
   * materialized (created, then closed without any append/flush), the whole
   * row is erased in the same transaction: the official seam treats a
   * never-appended session as never having existed, so close must not leave
   * a tombstone that permanently reserves the id and stays visible to
   * stat/list (#494 P1-1). The ownership token is re-verified under the row
   * lock first: a lost session is reported, never erased on someone else's
   * behalf. `erase: false` keeps an unmaterialized row (crash-style residue:
   * a close whose drain failed must retain the unpersisted evidence for ops
   * inspection, exactly like a crashed holder would).
   * @returns {{released: boolean, erased: boolean}}
   */
  async closeWrite(client, id, ownerToken, { erase = true } = {}) {
    const locked = await client.query(
      `SELECT materialized,
              (SELECT owner_token FROM ${this.q('ownership')} WHERE session_id = $1) AS owner_token
       FROM ${this.q('session')} WHERE id = $1 FOR UPDATE`, [id])
    if (locked.rows.length === 0) return { released: false, erased: false }
    if (locked.rows[0].owner_token !== ownerToken) return { released: false, erased: false }
    if (locked.rows[0].materialized !== true && erase) {
      // Cascades segment/event/ownership rows with it.
      await client.query(`DELETE FROM ${this.q('session')} WHERE id = $1`, [id])
      return { released: true, erased: true }
    }
    await this.releaseOwnership(client, id, ownerToken)
    return { released: true, erased: false }
  }

  /**
   * Delete one stored session inside `client`'s transaction while its write
   * claim (reservation) is held: row-lock the header, re-verify the ownership
   * token, then remove the row. `pgsp_event`, `pgsp_segment`, `pgsp_ownership`
   * and the derived search read-model tables all reference `pgsp_session`
   * with ON DELETE CASCADE, so this single row delete removes the session's
   * whole stored history — header, events, and every derived index row — in
   * one commit (DSH 0.4 session-deletion seam).
   *
   * Forks are untouched by construction: this backend copies fork history at
   * `create` (no shared stored prefix), so deleting a parent cannot change a
   * child.
   * @returns {{deleted: boolean}} `deleted: false` when the row was already
   *   gone (nothing to remove; no error — the reservation's delete resolves).
   */
  async deleteSession(client, id, ownerToken) {
    const locked = await client.query(
      `SELECT id FROM ${this.q('session')} WHERE id = $1 FOR UPDATE`, [id])
    if (locked.rows.length === 0) return { deleted: false }
    await this.verifyOwnership(client, id, ownerToken)
    await client.query(`DELETE FROM ${this.q('session')} WHERE id = $1`, [id])
    return { deleted: true }
  }

  /** Drop every provider table (schema namespace is dropped by callers). */
  async dropAll(client) {
    await client.query(`DROP TABLE IF EXISTS ${this.q('event')}, ${this.q('segment')}, ${this.q('ownership')}, ${this.q('meta')}, ${this.q('session')} CASCADE`)
  }
}

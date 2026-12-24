/**
 * The `ctx.sessionPersistence` service backed by PostgreSQL.
 *
 * Visible-surface rules implemented here:
 * - a created session is observable in this process from the moment `create`
 *   resolves (tracked by an in-process unmaterialized set), while other
 *   processes observe only `materialized` rows;
 * - single-writer ownership combines an in-process writer map with a Postgres
 *   advisory claim held on the store's shared lock-keeper connection (one per
 *   provider instance, never one per handle), plus a durable ownership row
 *   whose token every mutation re-verifies inside its short transaction;
 * - the live write path routes `session/event` by id to the active write
 *   handle, treats `session/flush` as the immediate durability checkpoint and
 *   `session/disposed` as the final drain-and-close, and persists nothing for
 *   a published session without an active write handle.
 * - session deletion (DSH 0.4 seam): `capabilities()` reports `delete: true`
 *   and `reserveDeletion(id)` takes the same cross-process write claim as a
 *   write open (advisory key on the shared lock keeper + durable ownership
 *   row) without waiting; while a reservation is held, `create` and write
 *   `open` refuse, `open(id, 'read')`/`stat`/`list` keep working, and the
 *   reservation's `delete()` removes the session's whole stored history in
 *   one transaction (`release()`/disposal end the claim without deleting).
 *
 * NOTE on encapsulation: cordis exposes services through shadow proxies that
 * re-bind method receivers, so this class deliberately uses ordinary
 * (underscore-prefixed) properties instead of `#private` fields — the same
 * reason the shipped TypeScript providers rely on compile-time `private`.
 */

import { randomUUID } from 'node:crypto'
import { SessionPersistence, SessionAlreadyExistsError, SessionAlreadyOwnedError,
  SessionFormatUnsupportedError, SessionHandleClosedError, SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  assertContiguous, materializeAppendBatch, materializeCreateHeader,
  sessionFormatVersionRefusal, validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { PgStore, isSessionUniqueViolationSafe } from './storage-helpers.js'
import { PgSessionStorage } from './storage.js'
import { PostgresSessionHandle } from './handle.js'

/** Bounded wait for a fork parent to store the prefix the child shares. */
const FORK_PREFIX_WAIT_MS = 5000

/** Error code (DSH 0.4 contract): the parent stores fewer than `endSeq` events. */
const SESSION_FORK_PREFIX_NOT_PERSISTED = 'SESSION_FORK_PREFIX_NOT_PERSISTED'
/** Error code (DSH 0.4 contract): seeded header's inherited count ≠ `endSeq`. */
const SESSION_FORK_INHERITED_COUNT_MISMATCH = 'SESSION_FORK_INHERITED_COUNT_MISMATCH'

/** Coded fork-contract error: plain Error carrying the stable `code` (the
 * runtime exposes no importable HarnessError class; consumers key on `code`). */
function forkContractError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export class PostgresSessionPersistence extends SessionPersistence {
  /** Every open handle of this instance. */
  handles = new Set()
  /** Active write handles: the routing table of the live write path. */
  writers = new Map()
  /** Ids created (not yet materialized) through this instance. */
  _unmaterialized = new Set()
  /** Ids whose writer admission is in flight (reservation against local races). */
  _acquiring = new Set()
  /** Held deletion reservations: id → reservation state (single-writer claim). */
  _reservations = new Map()
  _closing
  _store
  _storage
  _config
  _logError
  /** Bounded wait override hook (tests shrink it; production uses the constant). */
  _forkPrefixWaitMs = FORK_PREFIX_WAIT_MS

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - owning context; the
   *   service registers as `ctx.sessionPersistence` and disposes with it.
   * @param {object} config - normalized provider configuration.
   */
  constructor(ctx, config) {
    super(ctx)
    this._config = config
    this._store = new PgStore(config)
    this._storage = new PgSessionStorage(this._store, config.schema)
    this._logError = ctx.logger?.error?.bind(ctx.logger) ?? ((message) => { console.error(message) })
    this._store.setReporter(error => this._logError(`PostgreSQL persistence background error: ${String(error)}`))
    const self = this
    ctx.effect(function* () { yield () => self.close() }, 'session-persistence-postgres')
    this._install(ctx)
  }

  /** Ensure the schema exists; `apply` awaits this for fail-fast mounting. */
  start() {
    return this._store.start()
  }

  /** Install the live write path listeners on the owning context. */
  _install(ctx) {
    ctx.on('session/event', (session, event) => {
      const handle = this.writers.get(session.id)
      if (handle === undefined) return
      void handle.receive(event).catch((error) => {
        this._logError(`PostgreSQL persistence failed for ${session.id}: ${String(error)}`)
      })
    })
    // Seam barrier contract (@deepseek-ai/dsh-session-store `SessionStore.flush`):
    // the caller awaits every listener's returned promise and throws the first
    // rejection back to the flush trigger, so this must return the promise —
    // log and re-raise, never swallow.
    ctx.on('session/flush', (session) => {
      const handle = this.writers.get(session.id)
      if (handle === undefined) return
      return handle.flush().catch((error) => {
        this._logError(`PostgreSQL persistence flush failed for ${session.id}: ${String(error)}`)
        throw error
      })
    })
    ctx.on('session/disposed', (session) => {
      const handle = this.writers.get(session.id)
      if (handle === undefined) return
      void handle.close().catch((error) => {
        this._logError(`PostgreSQL handle close failed for ${session.id}: ${String(error)}`)
      })
    })
  }

  async create(header, options) {
    options?.signal?.throwIfAborted()
    const meta = materializeCreateHeader(header)
    if (meta.version !== SESSION_FORMAT_VERSION) {
      throw new SessionFormatUnsupportedError(sessionFormatVersionRefusal(meta.id, meta.version))
    }
    const inherited = options?.inheritedEventCount ?? 0
    if (meta.isSeeded === true && !(inherited > 0)) {
      throw new Error(`session "${meta.id}": inheritedEventCount is required when header.isSeeded is true`)
    }
    if (meta.isSeeded !== true && inherited !== 0) {
      throw new Error(`session "${meta.id}": inheritedEventCount must be omitted or 0 when header.isSeeded is false`)
    }
    await this.start()
    // A held deletion reservation owns the write claim for this id (DSH 0.4
    // deletion seam): stored or not, `create` is refused until it is released.
    if (this._reservations.has(meta.id)) throw new SessionAlreadyOwnedError(meta.id)
    if (this.writers.has(meta.id) || this.handles.has(meta.id) || this._acquiring.has(meta.id)) {
      throw new SessionAlreadyExistsError(meta.id)
    }
    const existing = await this._storage.sessionRow(meta.id, { includeUnmaterialized: true })
    if (existing !== undefined) throw new SessionAlreadyExistsError(meta.id)
    if (this._acquiring.has(meta.id)) throw new SessionAlreadyExistsError(meta.id)
    this._acquiring.add(meta.id)
    try {
      if (options?.parentSource !== undefined) {
        return await this._createFork(meta, inherited, options.parentSource, options.signal)
      }
      return await this._acquireWriter(meta, inherited, async client => {
        await this._storage.insertPlainSession(client, meta, inherited)
      })
    } finally {
      this._acquiring.delete(meta.id)
    }
  }

  /**
   * Fork creation, dual shape:
   * - DSH 0.3 (`source.events`): the caller supplies the complete child
   *   history (parent prefix through `endSeq`, the inherited marker when
   *   seeded, then the child's own events), so no parent row needs to exist
   *   and later parent appends cannot change the child.
   * - DSH 0.4 (`source.continuation`): the caller supplies only the child's
   *   own events from `endSeq`; this backend waits for an open parent writer
   *   to store its accepted events, requires the parent to exist with at
   *   least `endSeq` stored events, and copies that prefix from the parent's
   *   stored log before resolving (the 0.4 session-deletion promise that a
   *   copy keeps a deleted parent's children intact still holds: the prefix
   *   is physically copied at create).
   */
  async _createFork(meta, inherited, source, signal) {
    signal?.throwIfAborted()
    if (source?.continuation !== undefined) return this._createForkContinuation(meta, inherited, source, signal)
    if (!Array.isArray(source?.events)) {
      throw new TypeError(`session "${meta.id}": fork source must carry \`events\` (DSH 0.3 shape) or \`continuation\` (DSH 0.4 shape)`)
    }
    const events = materializeAppendBatch(source.events)
    assertContiguous(meta.id, events, 0)
    return this._acquireWriter(meta, inherited, async client => {
      await this._storage.insertForkSession(client, meta, inherited, events)
    }, { materialized: true })
  }

  /**
   * DSH 0.4 `parentSource.continuation` fork: the inherited-count gate runs
   * before the parent is read (`SESSION_FORK_INHERITED_COUNT_MISMATCH`), the
   * parent prefix wait is bounded and reports `SESSION_FORK_PREFIX_NOT_PERSISTED`
   * when the parent never stores `endSeq` events, and the prefix copy happens
   * inside the child's insert transaction so a fork either commits whole or
   * stores no child.
   */
  async _createForkContinuation(meta, inherited, source, signal) {
    signal?.throwIfAborted()
    const endSeq = PgStore.asCount(source.endSeq)
    if (meta.isSeeded === true && inherited !== endSeq) {
      throw forkContractError(SESSION_FORK_INHERITED_COUNT_MISMATCH,
        `session "${meta.id}": fork inherits ${String(inherited)} events but shares ${String(endSeq)} with its parent`)
    }
    const continuation = materializeAppendBatch(source.continuation)
    assertContiguous(meta.id, continuation, endSeq)
    await this.start()
    // Real claim conflicts only: `_acquiring` already names THIS create (the
    // caller marks its own admission before dispatching here), so checking it
    // again would self-refuse every continuation fork.
    if (this.writers.has(meta.id) || this._reservations.has(meta.id)) {
      throw new SessionAlreadyExistsError(meta.id)
    }
    const existing = await this._storage.sessionRow(meta.id, { includeUnmaterialized: true })
    if (existing !== undefined) throw new SessionAlreadyExistsError(meta.id)
    // Drain this process's live parent writer first, so its accepted events
    // are stored before the prefix is read (cross-process writers have their
    // batches committed transactionally per append; the bounded wait below
    // covers any residual scheduling skew).
    const parentWriter = this.writers.get(source.sessionId)
    if (parentWriter !== undefined) await parentWriter.flush()
    const deadline = Date.now() + this._forkPrefixWaitMs
    for (;;) {
      const parentRow = await this._storage.sessionRow(source.sessionId)
      if (parentRow === undefined) throw new SessionPersistenceNotFoundError(source.sessionId)
      if (PgStore.asCount(parentRow.nextSeq) >= endSeq) break
      if (Date.now() > deadline) {
        throw forkContractError(SESSION_FORK_PREFIX_NOT_PERSISTED,
          `fork parent "${source.sessionId}" stores fewer than ${String(endSeq)} events; the shared prefix was never persisted`)
      }
      signal?.throwIfAborted()
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    this._acquiring.add(meta.id)
    try {
      return await this._acquireWriter(meta, inherited, async client => {
        // Copy the parent's first `endSeq` stored events by value (append-only
        // log: any concurrent parent append can only extend past the cut), then
        // the child's own continuation — one insert transaction.
        const prefix = await this._storage.readEvents(source.sessionId, 0, endSeq)
        await this._storage.insertForkSession(client, meta, inherited, [...prefix, ...continuation])
      }, { materialized: true })
    } finally {
      this._acquiring.delete(meta.id)
    }
  }

  /**
   * Common writer admission: session advisory claim on the shared lock keeper,
   * the domain insert inside one short transaction, ownership row, and a handle
   * that owns the token. A failed creation releases the claim and its insert
   * rolls back. The writer handle itself never holds a pooled connection.
   */
  async _acquireWriter(meta, inherited, insert, { materialized = false } = {}) {
    const ownerToken = randomUUID()
    let lockToken
    let claimed = false
    try {
      lockToken = await this._store.tryAcquireWriteLock(meta.id)
      if (lockToken === undefined) throw new SessionAlreadyOwnedError(meta.id)
      try {
        await this._store.transaction(async (client) => {
          await insert(client)
          await this._storage.claimOwnership(client, meta.id, ownerToken)
        })
      } catch (error) {
        if (isSessionUniqueViolationSafe(error, this._storage.q('session'), meta.id)) {
          throw new SessionAlreadyExistsError(meta.id)
        }
        throw error
      }
      claimed = true
      if (!materialized) this._unmaterialized.add(meta.id)
      return this._admit(meta, 'write', inherited, { ownerToken, lockToken })
    } catch (error) {
      await this._abandonWriter(meta.id, ownerToken, lockToken, claimed)
      throw error
    }
  }

  /** Best-effort claim release after a failed acquisition (short transaction). */
  async _abandonWriter(id, ownerToken, lockToken, claimed) {
    const failures = []
    if (claimed) {
      try {
        const released = await this._store.transaction(client =>
          this._storage.releaseOwnership(client, id, ownerToken))
        if (!released) failures.push(new SessionOwnershipLostError(id))
      } catch (error) { failures.push(error) }
    }
    try { await this._store.releaseWriteLock(id, lockToken) }
    catch (error) { failures.push(error) }
    if (failures.length > 0) {
      this._logError(`PostgreSQL persistence claim cleanup failed for ${id}: ${
        String(failures.length === 1 ? failures[0] : new AggregateError(failures))}`)
    }
  }

  async open(id, access, options) {
    options?.signal?.throwIfAborted()
    await this.start()
    const row = await this._storage.sessionRow(id, { includeUnmaterialized: this._unmaterialized.has(id) })
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    this._storage.checkHeader(id, row.header)
    if (row.materialized) this._unmaterialized.delete(id)
    if (access === 'read') {
      return this._admit(row.header, 'read', row.inheritedEventCount)
    }
    // A held deletion reservation owns the write claim for this id: refuse the
    // write open the same way a live writer would (DSH 0.4 deletion seam).
    if (this._reservations.has(id)) throw new SessionAlreadyOwnedError(id)
    if (this.writers.has(id) || this._acquiring.has(id)) throw new SessionAlreadyOwnedError(id)
    this._acquiring.add(id)
    const ownerToken = randomUUID()
    let lockToken
    let claimed = false
    try {
      // Cross-process exclusion: a live holder keeps the advisory key on its
      // provider's lock keeper; a stale row belongs to a crashed holder (whose
      // keeper connection is gone, freeing the key) and is adopted here.
      lockToken = await this._store.tryAcquireWriteLock(id)
      if (lockToken === undefined) throw new SessionAlreadyOwnedError(id)
      await this._store.transaction(client => this._storage.claimOwnership(client, id, ownerToken))
      claimed = true
      // Write-open priming: refuse an uninterpretable log before any handle
      // exists, then retain the validated prefix in the handle so the
      // caller's restore read reuses it instead of transferring and decoding
      // the whole log a second time (#451).
      const stored = await this._storage.readEvents(id, 0, Number.MAX_SAFE_INTEGER)
      const validated = validateStoredEvents(row.header, stored)
      return this._admit(row.header, 'write', row.inheritedEventCount, { ownerToken, lockToken, primed: validated })
    } catch (error) {
      await this._abandonWriter(id, ownerToken, lockToken, claimed)
      throw error
    } finally {
      this._acquiring.delete(id)
    }
  }

  async stat(id, options) {
    options?.signal?.throwIfAborted()
    await this.start()
    const row = await this._storage.sessionRow(id, { includeUnmaterialized: this._unmaterialized.has(id) })
    if (row === undefined) return undefined
    if (row.materialized) this._unmaterialized.delete(id)
    // stat is header-only observation: formatStatus reports version state
    // instead of refusing, so an operator can see a migration-required store.
    return this._storage.snapshotFromRow(row)
  }

  async list(options) {
    options?.signal?.throwIfAborted()
    await this.start()
    const rows = await this._storage.listRows()
    for (const row of rows) this._unmaterialized.delete(row.id)
    const unmaterializedIds = [...this._unmaterialized]
    const extra = []
    for (const id of unmaterializedIds) {
      const row = await this._storage.sessionRow(id, { includeUnmaterialized: true })
      if (row !== undefined) extra.push(row)
      else this._unmaterialized.delete(id)
    }
    return [...rows, ...extra].map(row => this._storage.snapshotFromRow(row))
  }

  /** Backend-wide durability barrier over every active write handle. */
  async flush() {
    if (this._closing !== undefined) {
      throw new Error('PostgreSQL persistence is closing')
    }
    const results = await Promise.allSettled([...this.writers.values()].map(async (handle) => {
      try {
        await handle.flush()
      } catch (error) {
        // A handle closed mid-sweep counts as flushed: close itself drains.
        if (error instanceof SessionHandleClosedError) await handle.close()
        else throw error
      }
    }))
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length > 0) throw new AggregateError(failures, 'PostgreSQL flush failed')
  }

  /**
   * Backend capability report (DSH 0.4 seam): this backend deletes real rows
   * transactionally, so the deletion capability is available.
   */
  capabilities() {
    return { delete: true }
  }

  /**
   * Take and keep the session's cross-process write claim for deletion,
   * without waiting (DSH 0.4 seam). A session that does not exist still
   * yields a reservation; while it is held, `create` and write `open` refuse
   * and `open(id, 'read')`/`stat`/`list` keep working. For stored sessions the
   * durable ownership row is claimed too, so the deletion claim participates
   * in the same token discipline as a write handle and a crashed holder's
   * residue is adopted exactly like a stale write open.
   * @param {string} id - the session to reserve.
   * @param {{signal?: AbortSignal}} [options] - cancellation observed before
   *   the write claim is taken.
   * @returns {Promise<{delete(): Promise<void>, release(): Promise<void>, [Symbol.asyncDispose]: () => Promise<void>}>}
   *   the held reservation; the caller must delete or release it.
   * @throws {SessionAlreadyOwnedError} when this process already holds the
   *   write claim (writer, admission in flight, or another reservation) or
   *   another process holds its advisory write lock.
   */
  async reserveDeletion(id, options) {
    options?.signal?.throwIfAborted()
    await this.start()
    if (this.writers.has(id) || this._acquiring.has(id) || this._reservations.has(id)) {
      throw new SessionAlreadyOwnedError(id)
    }
    this._acquiring.add(id)
    const ownerToken = randomUUID()
    let lockToken
    let claimed = false
    try {
      lockToken = await this._store.tryAcquireWriteLock(id)
      if (lockToken === undefined) throw new SessionAlreadyOwnedError(id)
      const row = await this._storage.sessionRow(id, { includeUnmaterialized: true })
      if (row !== undefined) {
        await this._store.transaction(client => this._storage.claimOwnership(client, id, ownerToken))
        claimed = true
      }
      const reservation = { id, ownerToken, lockToken, stored: row !== undefined, claimed, state: 'held' }
      this._reservations.set(id, reservation)
      return this._deletionReservation(reservation)
    } catch (error) {
      await this._abandonWriter(id, ownerToken, lockToken, claimed)
      throw error
    } finally {
      this._acquiring.delete(id)
    }
  }

  /**
   * The `SessionDeletionReservation` contract (DSH 0.4): `delete()` removes
   * the stored history and releases the claim; `release()`/disposal end the
   * claim without deleting. `delete()` throws after `release()` or a previous
   * `delete()`; `release()` is idempotent and does nothing after `delete()`.
   */
  _deletionReservation(reservation) {
    const self = this
    return {
      async delete() {
        if (reservation.state !== 'held') {
          throw new Error(
            `session "${reservation.id}": deletion reservation already ${
              reservation.state === 'deleted' ? 'used by delete()' : 'released'
            }; it cannot delete again`)
        }
        if (reservation.stored) {
          const { deleted } = await self._store.transaction(client =>
            self._storage.deleteSession(client, reservation.id, reservation.ownerToken))
          // Consume the reservation only after the delete committed: on a
          // failed transaction the reservation stays `held` (claim intact, so
          // the caller can retry `delete()` or `release()`), per the seam's
          // single-consumer discipline.
          reservation.state = 'deleted'
          self._unmaterialized.delete(reservation.id)
          // The session-row delete cascades the ownership row; only when the
          // row vanished under a claim we hold (defensive: only this
          // reservation could have removed it) can an ownership row remain.
          await self._releaseReservationClaim(reservation, { ownershipRowSurvived: !deleted })
        } else {
          // Nothing stored: the reservation held only the write claim.
          reservation.state = 'deleted'
          self._unmaterialized.delete(reservation.id)
          await self._releaseReservationClaim(reservation, { ownershipRowSurvived: false })
        }
      },
      async release() {
        // Contract: release after delete does nothing; otherwise idempotent.
        if (reservation.state !== 'held') return
        reservation.state = 'released'
        await self._releaseReservationClaim(reservation, { ownershipRowSurvived: true })
      },
      [Symbol.asyncDispose]() {
        return this.release()
      },
    }
  }

  /**
   * Teardown shared by `delete` and `release`: drop the durable ownership row
   * (unless the session-row delete already cascaded it), release the advisory
   * claim on the shared lock keeper, and forget the reservation so the id is
   * writable again. Failures are reported through the logger and never leave
   * the registry holding a claim whose advisory key is already gone.
   */
  async _releaseReservationClaim(reservation, { ownershipRowSurvived }) {
    const failures = []
    if (reservation.claimed && ownershipRowSurvived) {
      try {
        const released = await this._store.transaction(client =>
          this._storage.releaseOwnership(client, reservation.id, reservation.ownerToken))
        if (!released) failures.push(new SessionOwnershipLostError(reservation.id))
      } catch (error) { failures.push(error) }
    }
    try { await this._store.releaseWriteLock(reservation.id, reservation.lockToken) }
    catch (error) { failures.push(error) }
    this._reservations.delete(reservation.id)
    if (failures.length > 0) {
      this._logError(`PostgreSQL persistence reservation cleanup failed for ${reservation.id}: ${
        String(failures.length === 1 ? failures[0] : new AggregateError(failures))}`)
    }
  }

  /** Teardown: drain and close every handle, then end the pool. Idempotent. */
  close() {
    this._closing ??= (async () => {
      const results = await Promise.allSettled([...this.handles].map(handle => handle.close()))
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      this.handles.clear()
      this.writers.clear()
      // Reservations live only while the process (and its lock keeper) does;
      // after the pool ends their advisory claims are gone by construction
      // and stale ownership rows follow the write-open adoption path.
      this._reservations.clear()
      try {
        await this._store.end()
      } catch (error) { failures.push(error) }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'PostgreSQL persistence disposal failed')
    })()
    return this._closing
  }

  /**
   * Build and register one handle; write handles join the live routing table.
   * A write open may pass its validated log prefix as `ownership.primed`; the
   * handle retains it for the caller's first read (#451 write-open priming).
   */
  _admit(header, access, inheritedEventCount, ownership) {
    const handle = new PostgresSessionHandle({
      storage: this._storage,
      header,
      access,
      inheritedEventCount,
      ownerToken: ownership?.ownerToken,
      lockToken: ownership?.lockToken,
      store: this._store,
      config: this._config,
      release: (handle, erased) => this._handleClosed(handle, erased),
      report: (id, error) => {
        this._logError(`PostgreSQL persistence failed for ${id}; durability checkpoint will reject: ${String(error)}`)
      },
    })
    if (access === 'write' && ownership?.primed !== undefined) handle.prime(ownership.primed)
    this.handles.add(handle)
    if (access === 'write') this.writers.set(header.id, handle)
    return handle
  }

  _handleClosed(handle, erased = false) {
    this.handles.delete(handle)
    // The unmaterialized creation phase ended with the write handle: either
    // a flush/append materialized the row (reads clean the set themselves)
    // or an erasing close removed it — only the erase needs the explicit
    // cleanup; a surviving tombstone must stay re-openable for the next
    // write open (#494 P1-1).
    if (erased) this._unmaterialized.delete(handle.id)
    const current = this.writers.get(handle.id)
    if (current === handle) this.writers.delete(handle.id)
  }
}

export default PostgresSessionPersistence

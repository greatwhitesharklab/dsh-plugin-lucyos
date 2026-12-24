/**
 * The per-session handle over a stored Postgres log.
 *
 * `append` persists its batch transactionally on resolution (best-effort
 * durability: the batch is committed and visible, and only a resolved `flush`
 * additionally materializes the session for other processes). Live routed
 * events (`session/event`) admit into a bounded batching window and persist on
 * the window deadline; `flush` and `close` drain the window through the same
 * transactional path. Every operation re-verifies the durable ownership token,
 * so a lost writer identity fails loudly as `SessionOwnershipLostError`. The
 * handle never holds a pooled connection: each write borrows one short
 * transaction and the session advisory lock lives on the store's shared lock
 * keeper (#462).
 */

import { SessionHandleClosedError, SessionReadOnlyError, SessionOwnershipLostError,
  materializeAppendBatch, validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import { LiveWriteWindow } from './livewrite.js'
import { yieldToEventLoop } from './storage-helpers.js'

/** Validation chunk: bounded fail-closed work per turn, then an event-loop yield (#451). */
const VALIDATE_CHUNK_EVENTS = 256

export class PostgresSessionHandle {
  #closed = false
  #closing
  #pending = Promise.resolve()
  #failure
  #window
  #primed

  /**
   * @param {object} parts
   * @param {import('./storage.js').PgSessionStorage} parts.storage
   * @param {object} parts.header - materialized stored header.
   * @param {'read'|'write'} parts.access
   * @param {number} parts.inheritedEventCount
   * @param {string} [parts.ownerToken] - write handles only.
   * @param {string} [parts.lockToken] - opaque token of the advisory claim held
   *   on the store's shared lock keeper (write handles only).
   * @param {import('./pool.js').PgStore} [parts.store] - advisory helpers.
   * @param {object} parts.config - normalized provider configuration.
   * @param {(handle: PostgresSessionHandle, erased: boolean) => void} parts.release - service callback on close completion.
   * @param {(id: string, error: unknown) => void} parts.report - failure sink.
   */
  constructor({ storage, header, access, inheritedEventCount, ownerToken, lockToken, store,
    config, release, report }) {
    this.storage = storage
    this.header = header
    this.access = access
    this.inheritedEventCount = inheritedEventCount
    this.ownerToken = ownerToken
    this.lockToken = lockToken
    this.store = store
    this.config = config
    this.release = release
    this.report = report
    if (access === 'write') {
      this.#window = new LiveWriteWindow({
        delayMs: config.liveBatchDelayMs,
        maxEvents: config.liveBatchMaxEvents,
        persist: async (batch) => {
          await storage.storeTransaction(client => storage.appendBatch(client, header.id, ownerToken, batch))
        },
        report: (error) => {
          if (error?.name === 'SessionOwnershipLostError') this.#failure = error
          report(header.id, error)
        },
      })
    }
  }

  get id() { return this.header.id }

  /**
   * Retain the validated write-open prefix for the immediate restore read, so
   * opening for write does not transfer and decode the whole log a second
   * time (`receive`/`append` invalidate it; mirrors the SQLite provider).
   * @param {readonly object[]} events - exclusively owned validated prefix.
   */
  prime(events) { this.#primed = events }

  #check(operation = 'access') {
    if (this.#closing !== undefined || this.#closed) throw new SessionHandleClosedError(this.id, operation)
    if (this.#failure !== undefined) throw this.#failure
  }

  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
    this.#check('read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new RangeError('read offset and length must be non-negative safe integers')
    }
    await this.#pending
    this.#check('read')
    options?.signal?.throwIfAborted()
    const primed = this.#primed
    this.#primed = undefined
    let events
    if (primed !== undefined) {
      // The write-open prefix already passed fail-closed validation before
      // this handle existed; hand out the requested slice without a second
      // storage transfer or a second validation pass.
      events = primed.slice(offset, offset + length)
    } else {
      events = await this.storage.readEvents(this.id, offset, length)
      options?.signal?.throwIfAborted()
    }
    // Fail-closed vocabulary validation on every returned slice; decoded JSONB
    // values are exclusively owned.
    return { eventState: 'detached', events: await this.#validated(events, options) }
  }

  /**
   * Fail-closed vocabulary validation chunked with event-loop yields so
   * validating a large log cannot monopolize the turn. Chunk-by-chunk the
   * adopted records are written back, so the handed-out array ends up exactly
   * as a whole-array `validateStoredEvents` would have left it — including
   * refusing at the first invalid record.
   */
  async #validated(events, options) {
    for (let start = 0; start < events.length; start += VALIDATE_CHUNK_EVENTS) {
      options?.signal?.throwIfAborted()
      const validated = validateStoredEvents(this.header, events.slice(start, start + VALIDATE_CHUNK_EVENTS))
      for (let index = 0; index < validated.length; index++) events[start + index] = validated[index]
      if (start + VALIDATE_CHUNK_EVENTS < events.length) await yieldToEventLoop()
    }
    return events
  }

  async append(events, options) {
    this.#check('append')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (events.length === 0) return
    options?.signal?.throwIfAborted()
    const batch = materializeAppendBatch(events)
    this.#primed = undefined
    // Live and explicit batches own separate durable writes; drain admitted
    // live events first so an aborted explicit append cannot strand them.
    await this.#drainLive()
    while (this.#window.length > 0) await this.#drainLive()
    options?.signal?.throwIfAborted()
    return this.#enqueue(async () => {
      options?.signal?.throwIfAborted()
      await this.storage.storeTransaction(client => this.storage.appendBatch(client, this.id, this.ownerToken, batch))
    })
  }

  async flush(options) {
    this.#check('flush')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
    options?.signal?.throwIfAborted()
    do { await this.#drainLive() } while (this.#window.length > 0)
    return this.#enqueue(async () => {
      options?.signal?.throwIfAborted()
      await this.storage.storeTransaction(client => this.storage.materialize(client, this.id, this.ownerToken))
    })
  }

  /**
   * Admit one live routed event into the batching window (also while close is
   * draining). Admission resolves immediately; durability requires flush.
   */
  receive(event) {
    try {
      this.#checkStorageFailure()
      if (this.#closed) throw new SessionHandleClosedError(this.id, 'receive')
      this.#primed = undefined
      const snapshot = materializeAppendBatch([event])
      this.#window.append(snapshot)
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Drain admitted live records without forcing an empty session to materialize. */
  #drainLive() {
    if (this.#window.length === 0 && !this.#window.active) return this.#pending
    return this.#window.drain()
  }

  #checkStorageFailure() {
    if (this.#failure !== undefined) throw this.#failure
  }

  #enqueue(operation) {
    const next = this.#pending.then(async () => {
      this.#checkStorageFailure()
      await operation()
    })
    this.#pending = next.then(() => undefined, () => undefined)
    return next
  }

  close() {
    if (this.#closing !== undefined) return this.#closing
    const drained = this.access === 'write' ? this.#drainLive() : undefined
    let drainedCleanly = true
    this.#closing = (async () => {
      const failures = []
      if (drained !== undefined) {
        try {
          let draining = drained
          for (;;) {
            await draining
            await this.#pending
            if (this.#window.length === 0) break
            draining = this.#drainLive()
          }
          if (this.#failure !== undefined) failures.push(this.#failure)
        } catch (error) {
          failures.push(error)
          drainedCleanly = false
        }
        // A failed drain leaves unpersisted residue: the close must not
        // erase the row in that state (the residue is the evidence, #494).
        if (this.#failure !== undefined) drainedCleanly = false
      }
      await this.#pending
      this.#closed = true
      let erased = false
      if (this.access === 'write') {
        // Single transaction: release the ownership row, and when the session
        // was never materialized (create → close with no append/flush), erase
        // the row entirely — the official seam treats a never-appended session
        // as never having existed (no permanent id reservation, stat/list
        // invisible again) instead of leaving a tombstone (#494 P1-1).
        try {
          const outcome = await this.storage.storeTransaction(client =>
            this.storage.closeWrite(client, this.id, this.ownerToken, { erase: drainedCleanly }))
          if (!outcome.released) failures.push(new SessionOwnershipLostError(this.id))
          erased = outcome.erased
        } catch (error) { failures.push(error) }
        try { await this.store.releaseWriteLock(this.id, this.lockToken) }
        catch (error) { failures.push(error) }
      }
      try { this.release(this, erased) }
      catch (error) { failures.push(error) }
      if (failures.length > 1) throw new AggregateError(failures, `session "${this.id}": close failed to drain and release`)
      if (failures.length === 1) throw failures[0]
    })()
    return this.#closing
  }

  [Symbol.asyncDispose]() { return this.close() }
}

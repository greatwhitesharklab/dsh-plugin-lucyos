/**
 * Thin node-pg wrapper owning the connection pool, the schema migration, the
 * advisory-lock helpers behind single-writer ownership, and the credential
 * hygiene for surfaced errors. All storage statements live in the provider
 * modules; this layer only moves parameters and transactions.
 *
 * Write ownership liveness is carried by session-level advisory locks on one
 * store-owned "lock keeper" connection shared by every write handle of this
 * provider instance. The keeper is a single fixed connection (never one per
 * session), so the number of open write handles no longer scales the pool
 * footprint; append/flush/ownership mutations borrow short-lived pooled
 * transactions instead (#462).
 */

import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { describeTarget, wrapPgError } from './config.js'
import { schemaStatements } from './schema.js'

/**
 * Advisory lock family for provider write ownership. Two-key form
 * `pg_try_advisory_lock(K1, K2)`; K2 is a 32-bit FNV-1a of the session id, so
 * a hash collision can only ever produce extra mutual exclusion (fail-closed),
 * never shared writes.
 */
const ADVISORY_FAMILY = 0x4453_4500 % 2_147_483_647

/**
 * Advisory lock family for schema migrations. Two pools of the same schema
 * (the persistence row and the #448 query row each own one) boot concurrently
 * in one composition, and `CREATE SCHEMA IF NOT EXISTS` itself races under
 * concurrency (duplicate key on pg_namespace) — the transaction-scoped lock
 * serializes migrations per schema across pools and processes.
 */
const MIGRATION_FAMILY = 0x4D4947_52 % 2_147_483_647

/** 32-bit FNV-1a over the session id, forced into positive int4 range. */
function advisoryKey2(id) {
  let hash = 0x811c9dc5
  const text = String(id)
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash & 0x7fffffff
}

export { advisoryKey2, ADVISORY_FAMILY }

/** One pooled Postgres store. */
export class PgStore {
  /** @type {Promise<void>|undefined} schema migration completion */
  #started
  /** @type {Promise<void>|undefined} pool shutdown completion */
  #closing
  /** @type {((error: unknown) => void)|undefined} background error reporter */
  #reporter
  /** @type {Promise<pg.PoolClient>|undefined} lazy lock-keeper connection */
  #keeperPromise
  /** @type {pg.PoolClient|undefined} live lock-keeper client */
  #keeperClient
  /** @type {((error: Error) => void)|undefined} keeper error listener (removed on release) */
  #keeperOnError
  /** @type {Map<string, string>} session id -> acquisition token for locks held on the keeper */
  #keeperLocks = new Map()
  /** @type {Promise<void>} serializes keeper queries (one client, ordered lock ops) */
  #keeperQueue = Promise.resolve()

  /**
   * @param {object} config - normalized provider configuration.
   * @param {string} qualified - schema-qualified table prefix helper output,
   *   used by callers; the store only needs the raw schema name for DDL.
   */
  constructor(config) {
    this.config = config
    this.pool = new pg.Pool({
      ...(config.connectionString ? { connectionString: config.connectionString } : {}),
      ...(config.host !== undefined ? { host: config.host } : {}),
      ...(config.port !== undefined ? { port: config.port } : {}),
      ...(config.user !== undefined ? { user: config.user } : {}),
      ...(config.password !== undefined ? { password: config.password } : {}),
      ...(config.database !== undefined ? { database: config.database } : {}),
      ...(config.ssl !== undefined ? { ssl: config.ssl } : {}),
      // TCP keepalive: a half-open connection (network black hole, NAT drop)
      // otherwise pins a pool slot forever on a socket that never errors
      // (#494: the live 120s session_search queue-head stall). Detect dead
      // peers and free the slot loudly instead of never returning.
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      application_name: config.applicationName ?? 'dsh-pgsp',
      max: config.poolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statement_timeout: config.statementTimeoutMs,
    })
    // Idle-client errors (connection resets) surface asynchronously.
    this.pool.on('error', (error) => {
      try { this.#reporter?.(error) } catch { /* reporting must never throw */ }
    })
  }

  /** Install the background error reporter (typically the context logger). */
  setReporter(report) {
    this.#reporter = report
  }

  /** Ensure the schema exists exactly once; concurrent callers join the run. */
  start() {
    this.#started ??= this.#migrate()
    return this.#started
  }

  async #migrate() {
    const client = await this.#connect('schema migration')
    try {
      await client.query('BEGIN')
      // Serialize concurrent migrations of one schema (both plugin rows of
      // this package boot their pools at the same time in one composition).
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [MIGRATION_FAMILY, advisoryKey2(this.config.schema)])
      try {
        for (const statement of schemaStatements(this.config.schema)) {
          await client.query(statement)
        }
        await client.query('COMMIT')
      } catch (error) {
        try { await client.query('ROLLBACK') } catch { /* connection is being torn down anyway */ }
        throw error
      }
    } catch (error) {
      throw wrapPgError(this.config, 'schema migration', error)
    } finally {
      client.release()
    }
  }

  /** One pooled client, with connection failures wrapped credential-free. */
  async #connect(operation) {
    try {
      return await this.pool.connect()
    } catch (error) {
      throw wrapPgError(this.config, `connection (${operation})`, error)
    }
  }

  /** Pooled client for caller-managed lifecycles (test cleanup, diagnostics). */
  async connectExclusive(operation) {
    return this.#connect(operation)
  }

  /**
   * One shared lock-keeper connection. It holds the session-level advisory
   * locks of every live write handle of this store, so handles never hold a
   * pooled connection of their own; the keeper exists only while at least one
   * write handle holds a lock.
   */
  async #getKeeper() {
    if (this.#keeperClient !== undefined) return this.#keeperClient
    this.#keeperPromise ??= (async () => {
      const client = await this.#connect('write ownership')
      const onError = (error) => this.#loseKeeper(client, error)
      this.#keeperOnError = onError
      client.on('error', onError)
      this.#keeperClient = client
      return client
    })()
    try {
      return await this.#keeperPromise
    } catch (error) {
      this.#keeperPromise = undefined
      throw error
    }
  }

  /** Keeper connection died: its advisory locks are gone; fail loud and reacquire lazily. */
  #loseKeeper(client, error) {
    if (client !== this.#keeperClient) return
    const heldClaims = this.#keeperLocks.size
    this.#keeperClient = undefined
    this.#keeperPromise = undefined
    if (this.#keeperOnError !== undefined) {
      try { client.removeListener('error', this.#keeperOnError) } catch { /* listener cleanup is best effort */ }
      this.#keeperOnError = undefined
    }
    this.#keeperLocks.clear()
    try { client.release(error) } catch { /* connection already gone */ }
    // Fail loud with the ownership semantics spelled out: every advisory
    // claim on this keeper just lost its liveness, so in-flight writers fail
    // via their next token check and concurrent write-opens may adopt the
    // stale durable rows (#462).
    try {
      this.#reporter?.(new Error(
        `write-ownership lock keeper connection lost: ${heldClaims} advisory claim(s) dropped; ` +
        `in-flight writers fail via SessionOwnershipLostError, and the next write open adopts the stale ownership rows`,
        { cause: error }))
    } catch { /* reporting must never throw */ }
  }

  /** Serialize operations that must observe one ordered keeper connection. */
  #enqueueKeeper(operation) {
    const run = this.#keeperQueue.then(operation, operation)
    this.#keeperQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Return the idle keeper to the pool (no session advisory locks remain). */
  #releaseKeeperLocked() {
    const client = this.#keeperClient
    this.#keeperClient = undefined
    this.#keeperPromise = undefined
    if (client !== undefined) {
      if (this.#keeperOnError !== undefined) {
        try { client.removeListener('error', this.#keeperOnError) } catch { /* listener cleanup is best effort */ }
        this.#keeperOnError = undefined
      }
      try { client.release() } catch { /* pool teardown owns it */ }
    }
  }

  /**
   * Acquire the session-level advisory claim for a write handle on the shared
   * keeper. Returns an opaque acquisition token (store it per handle) or
   * undefined when another live holder (process or service instance) owns the
   * key. The token makes release safe after a keeper reconnect: a stale handle
   * can never unlock a newer handle's claim for the same session.
   */
  async tryAcquireWriteLock(id) {
    return this.#enqueueKeeper(async () => {
      const client = await this.#getKeeper()
      try {
        if (this.#keeperLocks.has(id)) return undefined
        const result = await client.query('SELECT pg_try_advisory_lock($1, $2) AS held',
          [ADVISORY_FAMILY, advisoryKey2(id)])
        if (result.rows[0].held !== true) return undefined
        const lockToken = randomUUID()
        this.#keeperLocks.set(id, lockToken)
        return lockToken
      } catch (error) {
        if (error instanceof pg.DatabaseError || isConnectionError(error)) {
          this.#loseKeeper(client, error)
          throw markWrapped(wrapPgError(this.config, 'write ownership', error))
        }
        throw error
      }
    })
  }

  /**
   * Release one session advisory claim from the shared keeper. A stale token
   * (keeper reconnected, locks already lost) is a no-op; the durable ownership
   * row token remains the authority every mutation re-verifies.
   */
  async releaseWriteLock(id, lockToken) {
    return this.#enqueueKeeper(async () => {
      if (lockToken === undefined || this.#keeperLocks.get(id) !== lockToken) return
      const client = this.#keeperClient
      if (client === undefined) {
        this.#keeperLocks.delete(id)
        return
      }
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [ADVISORY_FAMILY, advisoryKey2(id)])
        this.#keeperLocks.delete(id)
      } catch (error) {
        if (error instanceof pg.DatabaseError || isConnectionError(error)) {
          this.#loseKeeper(client, error)
          throw markWrapped(wrapPgError(this.config, 'write ownership', error))
        }
        throw error
      } finally {
        this.#keeperLocks.delete(id)
        if (this.#keeperLocks.size === 0) this.#releaseKeeperLocked()
      }
    })
  }

  /**
   * Run one pooled query; BIGINT columns are returned as strings by node-pg
   * and must be converted by callers via {@linkcode asCount}.
   */
  async query(text, values) {
    try {
      return await this.pool.query(text, values)
    } catch (error) {
      throw wrapPgError(this.config, 'query', error)
    }
  }

  /**
   * Run one pooled query bound to an AbortSignal: the query runs on a
   * dedicated client and, when the signal fires while it is in flight, the
   * backend is cancelled through `pg_cancel_backend` from a second pooled
   * connection, so a timed-out search actually stops its PG work and frees
   * the pool slot (#494: timeouts used to abandon only the caller while the
   * query kept running server-side). Without a signal this is exactly
   * {@linkcode PgStore.query}.
   */
  async queryWithSignal(text, values, signal) {
    if (signal === undefined) return this.query(text, values)
    const client = await this.#connect('cancellable query')
    let cancelled = false
    let onAbort
    try {
      if (signal.aborted) throw signal.reason ?? new Error('query aborted before start')
      const backend = await client.query('SELECT pg_backend_pid() AS pid')
      const backendPid = backend.rows[0]?.pid
      onAbort = () => {
        cancelled = true
        // Fire-and-forget from a separate pooled connection; cancelling an
        // already-finished backend is a harmless no-op.
        this.pool.query('SELECT pg_cancel_backend($1) AS cancelled', [backendPid])
          .catch(() => { /* the in-flight query's own failure is the evidence */ })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      return await client.query(text, values)
    } catch (error) {
      if (cancelled) throw markWrapped(wrapPgError(this.config, 'cancelled query', error))
      throw error
    } finally {
      if (onAbort !== undefined) {
        try { signal.removeEventListener('abort', onAbort) } catch { /* listener teardown is best effort */ }
      }
      client.release()
    }
  }

  /** Run `fn(client)` inside one transaction; rolls back on throw.
   *
   * Only node-pg failures (protocol or connection level) are wrapped with the
   * credential-free target; domain errors thrown by `operation` propagate
   * unchanged.
   */
  async transaction(operation) {
    const client = await this.#connect('transaction')
    try {
      await client.query('BEGIN')
      let result
      try {
        result = await operation(client)
        await client.query('COMMIT')
      } catch (error) {
        try { await client.query('ROLLBACK') } catch { /* keep the original failure */ }
        throw error
      }
      return result
    } catch (error) {
      if (error instanceof pg.DatabaseError || isConnectionError(error)) {
        throw markWrapped(wrapPgError(this.config, 'transaction', error))
      }
      throw error
    } finally {
      client.release()
    }
  }

  /**
   * Try to acquire this process's advisory claim on a session for a dedicated
   * writer client. Returns false when any other holder (process or handle)
   * owns the key.
   */
  async tryAdvisoryLock(client, id) {
    const result = await client.query('SELECT pg_try_advisory_lock($1, $2) AS held',
      [ADVISORY_FAMILY, advisoryKey2(id)])
    return result.rows[0].held === true
  }

  /** Release the advisory claim; only valid on the acquiring client. */
  async advisoryUnlock(client, id) {
    await client.query('SELECT pg_advisory_unlock($1, $2)', [ADVISORY_FAMILY, advisoryKey2(id)])
  }

  /** End the pool; joins an in-flight migration first. */
  end() {
    this.#closing ??= (async () => {
      await this.#started?.catch(() => { /* a failed start must not block teardown */ })
      // Return the keeper before ending the pool; queued lock work drains first.
      await this.#enqueueKeeper(async () => {
        this.#keeperLocks.clear()
        this.#releaseKeeperLocked()
      }).catch(() => { /* keeper teardown must never block pool shutdown */ })
      await this.pool.end().catch((error) => {
        throw wrapPgError(this.config, 'pool shutdown', error)
      })
    })()
    return this.#closing
  }

  /** Convert one BIGINT string from node-pg into a safe integer. */
  static asCount(value) {
    const number = typeof value === 'number' ? value : Number(value)
    if (!Number.isSafeInteger(number) || number < 0) {
      throw new Error(`PostgreSQL persistence: expected a non-negative BIGINT, got ${String(value)}`)
    }
    return number
  }
}

/** Marker helper so `transaction` can rethrow already-contextualized errors. */
export function markWrapped(error) {
  if (error && typeof error === 'object') error.wrappedByPgStore = true
  return error
}

/** Connection-level failures (DNS, refusal, reset) carry libuv `E*` codes. */
export function isConnectionError(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && /^(E[A-Z]+|ENOTFOUND)$/.test(error.code)
}

export { describeTarget }

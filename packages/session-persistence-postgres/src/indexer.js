/**
 * Background indexer for the PG-native session search read model (#448).
 *
 * The disposable index is maintained as a revision-difference loop over the
 * persistence listing, so it can be interrupted, restarted, or run by
 * several generations of processes without a separate cursor:
 *
 * - the per-session checkpoint rows (`pgsp_search_index.revision`) ARE the
 *   resume point — a completed session is never re-read, a changed one is
 *   rebuilt whole (documents for an entire session are recomputed together
 *   so folded event surfaces stay consistent within the session), and a
 *   vanished session's rows are removed;
 * - one scan pass processes at most `maxSessions` sessions (default 20 per
 *   the issue), reading each cold log outside any transaction and then
 *   committing the whole batch — documents plus the revision checkpoints
 *   plus the global generation bump — inside ONE transaction that first
 *   takes the search advisory lock and re-verifies every session's stored
 *   revision (a session appended mid-read is deferred to the next pass, not
 *   committed stale);
 * - the first full pass flips the singleton status `backfilling` → `ready`;
 *   searches refuse to serve the indexed corpus before that (fast, honest
 *   `SESSION_QUERY_INDEX_FAILED`, never a fabricated empty page).
 *
 * Fail-soft with evidence: an unreadable/unfoldable session is committed as
 * an error checkpoint (covered for readiness) and reported through the
 * configured logger, so the failure is observable in `pgsp_search_index.error`
 * instead of wedging the backfill. Error checkpoints are retried WITHOUT a
 * revision change: per-session retry counts drive an exponential backoff
 * (scan window doubled per attempt, capped), so one transient cold-read
 * failure can never leave a session silently unsearchable forever (#494
 * P1-6); retry logs are throttled to the first failure and doubling attempts.
 *
 * Active live sessions (#466) are excluded from the pending diff: their
 * documents are served from memory at query time, so their moving revisions
 * must not hold the durable index in a permanent "catching up" state.
 * Readiness additionally requires an authoritative persistence listing
 * (`bound`) and a non-empty corpus; an unbound provider or an empty listing
 * never flips the state to `ready`.
 */

import { buildSessionEventSearchDocuments, readColdSessionLog } from '@deepseek-ai/dsh-session-query'
import { sanitizeFtsText } from './query/token-oracle.js'
import { SEARCH_ADVISORY_FAMILY, searchAdvisoryKey } from './search-index.js'

const BUDGET_EXCEEDED = Symbol('indexer-budget-exceeded')

/** Retry-backoff ceiling for failed cold reads (#494 P1-6). */
const COLD_RETRY_MAX_DELAY_MS = 60_000

export class SessionSearchIndexer {
  /** @type {Promise<unknown>|undefined} tail of the single-flight queue */
  #queue = Promise.resolve()
  #stopped = false
  #timer = undefined
  #storage
  #oracle
  #listSessions
  #coldLog
  #config
  #log
  #onCommitted
  #liveSessionIds
  #loggedFailures = new WeakSet()
  /** @type {Map<string, {count: number, nextAttemptAt: number}>} per-session error-checkpoint retry state (#494). */
  #coldReadRetries = new Map()

  /**
   * @param {object} deps
   * @param {import('./search-index.js').PgSearchIndexStorage} deps.storage - search index storage ops.
   * @param {import('./query/token-oracle.js').Fts5TokenOracle} deps.oracle - FTS5 tokenization oracle.
   * @param {() => Promise<Array<{header: object, revision: (string|bigint|number)}>>} deps.listSessions - persistence listing.
   *   May also resolve `{ sessions, bound }`; `bound: false` means the
   *   persistence provider is not mounted and the listing is not authoritative.
   * @param {(() => Promise<Iterable<string>>|Iterable<string>)} [deps.liveSessionIds] - ids of active live sessions to exclude from pending work.
   * @param {(sessionId: string, signal?: AbortSignal) => Promise<object>} deps.coldLog - cold read of one stored session log.
   * @param {object} deps.config - { batchSessions, scanIntervalMs }.
   * @param {(message: string) => void} [deps.log] - warning sink.
   * @param {(stats: object) => void} [deps.onCommitted] - batch commit observer (tests).
   */
  constructor({ storage, oracle, listSessions, liveSessionIds, coldLog, config, log, onCommitted }) {
    this.#storage = storage
    this.#oracle = oracle
    this.#listSessions = listSessions
    this.#liveSessionIds = liveSessionIds
    this.#coldLog = coldLog
    this.#config = config
    this.#log = log ?? (() => {})
    this.#onCommitted = onCommitted
  }

  /** Enqueue one unit of indexer work behind everything already queued. */
  #enqueue(operation) {
    const run = this.#queue.then(operation, operation)
    this.#queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Start the background scan loop (idempotent). */
  start() {
    if (this.#timer !== undefined || this.#stopped) return
    this.#schedule(0)
  }

  #schedule(delayMs) {
    if (this.#stopped) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (this.#stopped) return
      void this.#enqueue(() => this.#tick()).catch(() => { /* tick reports its own failures */ })
    }, delayMs)
    this.#timer.unref?.()
  }

  async #tick() {
    if (this.#stopped) return { remaining: 0 }
    let stats
    try {
      // This tick already holds the single-flight queue slot (#schedule
      // enqueued it), so it must call #scanPass directly: runOnce() enqueues
      // #scanPass behind the queue, which would wait for this tick forever.
      stats = await this.#scanPass()
    } catch (error) {
      if (!(error instanceof Error && this.#loggedFailures.has(error))) {
        this.#log(`session search indexer scan failed: ${describe(error)}`)
      }
      // A failed pass retries after the scan window instead of hot-looping;
      // #scanPass has already logged the failing batch/session ids.
      this.#schedule(this.#config.scanIntervalMs)
      return { committed: 0, skipped: 0, removed: 0, remaining: 1, markedReady: false }
    }
    // Keep backfilling immediately while a first full pass (or a large
    // backlog) is in progress; otherwise idle until the next scan window.
    this.#schedule(stats.remaining > 0 ? 0 : this.#config.scanIntervalMs)
    return stats
  }

  /** Stop the loop; an in-flight batch commit finishes first. */
  async stop() {
    this.#stopped = true
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    await this.#queue.catch(() => { /* queue never rejects */ })
  }

  /**
   * Run one bounded scan pass synchronously (single-flight). Used by the
   * background loop (its own batch size) and by the engine's query-time
   * sync (the inline bound).
   * @param {object} [options]
   * @param {number} [options.maxSessions] - override the batch size.
   * @param {AbortSignal} [options.signal] - cancel the pass (including while queued or mid cold-read).
   * @param {number} [options.timeBudgetMs] - wall-clock budget for the pass; on expiry
   *   the sessions already built are committed and the pass returns partial stats.
   * @returns {Promise<{committed: number, skipped: number, removed: number, remaining: number, markedReady: boolean}>}
   */
  runOnce(options = {}) {
    const { signal } = options
    const run = this.#enqueue(() => {
      if (signal?.aborted) throw abortError()
      return this.#scanPass(options)
    })
    return signal === undefined ? run : waitAbortable(run, signal)
  }

  async #scanPass({ maxSessions, signal, timeBudgetMs } = {}) {
    const budgetMs = timeBudgetMs ?? undefined
    const deadline = budgetMs === undefined ? undefined : Date.now() + budgetMs
    if (signal?.aborted) throw abortError()
    const batchLimit = Math.max(1, maxSessions ?? this.#config.batchSessions)
    let batchIds = []
    let phase = 'scan'
    try {
      const listing = normalizeListing(await this.#listSessions())
      if (!listing.bound) {
        // The persistence provider is not mounted yet: an empty listing is not
        // authoritative coverage, so never settle readiness and never delete
        // index rows based on it.
        return { committed: 0, skipped: 0, removed: 0, remaining: 0, markedReady: false }
      }
      const listed = listing.sessions
      if (signal?.aborted) throw abortError()
      const liveIds = new Set(await this.#resolveLiveSessionIds())
      const listedById = new Map(listed.map((snapshot) => [snapshot.header.id, snapshot]))
      const indexedRows = await this.#storage.listIndexedRevisions()
      const indexed = new Map(indexedRows.map((row) => [row.sessionId, row]))

      const removeIds = [...indexed.keys()].filter((id) => !listedById.has(id))
      const pendingIds = []
      for (const id of [...listedById.keys()].sort()) {
        if (liveIds.has(id)) continue
        const snapshot = listedById.get(id)
        const row = indexed.get(id)
        const revisionMoved = row === undefined || row.revision !== String(snapshot.revision)
        const retryDue = row?.error != null && this.#coldReadRetryDue(id)
        if (revisionMoved || retryDue) pendingIds.push(id)
      }

      batchIds = pendingIds.slice(0, batchLimit)
      const batch = []
      for (const id of batchIds) {
        if (signal?.aborted) throw abortError()
        if (deadline !== undefined && Date.now() >= deadline) break
        const snapshot = listedById.get(id)
        try {
          const entry = await this.#buildWithinBudget(id, snapshot, { signal, deadline })
          if (entry === BUDGET_EXCEEDED) break
          batch.push(entry)
        } catch (error) {
          if (isAbort(error)) throw error
          const attempts = this.#recordColdReadFailure(id)
          if (attempts === 1 || Number.isInteger(Math.log2(attempts))) {
            this.#log(`session search indexed "${id}" as failed checkpoint (attempt ${attempts}, retry in ${this.#coldReadBackoffMs(attempts)}ms): ${describe(error)}`)
          }
          batch.push({
            sessionId: id,
            revision: String(snapshot.revision),
            header: snapshot.header,
            documents: [],
            error: describe(error),
          })
        }
      }

      let markedReady = false
      let committed = 0
      let skipped = 0
      let removed = 0
      phase = 'commit'
      await this.#storage.store.transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [SEARCH_ADVISORY_FAMILY, searchAdvisoryKey('search-index')])
        if (removeIds.length > 0) {
          await this.#storage.deleteSessions(client, removeIds)
          removed = removeIds.length
        }
        if (batch.length > 0) {
          // Version recheck INSIDE the transaction: a session appended between
          // the cold read and this commit is deferred, never committed stale.
          const stored = await this.#storage.readStoredRevisions(client, batch.map((entry) => entry.sessionId))
          const commitEntries = []
          for (const entry of batch) {
            if (stored.get(entry.sessionId) !== entry.revision) { skipped += 1; continue }
            commitEntries.push(entry)
          }
          if (commitEntries.length > 0) {
            await this.#storage.commitBatch(client, commitEntries)
            committed = commitEntries.length
            // Success clears a session's retry state; a committed ERROR
            // checkpoint keeps it, so the backoff window still applies (#494).
            for (const entry of commitEntries) {
              if (entry.error === undefined) this.#coldReadRetries.delete(entry.sessionId)
            }
          }
        }
        const remaining = pendingIds.length - committed
        if (listed.length > 0 && remaining === 0 && (batch.length > 0 || removeIds.length > 0 || pendingIds.length === 0)) {
          // A full pass found nothing pending (this pass finished the backlog,
          // or the corpus was already fully covered). Only a bound, non-empty
          // corpus with nothing pending may flip readiness.
          const state = await this.#storage.readStateVia(client)
          if (state !== undefined && state.status !== 'ready') {
            await this.#storage.markReady(client)
            markedReady = true
          }
        }
      })

      const stats = { committed, skipped, removed, remaining: pendingIds.length - committed, markedReady }
      this.#onCommitted?.(stats)
      return stats
    } catch (error) {
      if (!isAbort(error)) {
        const label = phase === 'commit'
          ? `session search indexer commit failed for batch [${batchIds.join(', ')}]`
          : 'session search indexer scan failed'
        this.#log(`${label}: ${describe(error)}`)
        if (error instanceof Error) this.#loggedFailures.add(error)
      }
      throw error
    }
  }

  /**
   * Cold-read one stored session and build its sanitized, tokenized search
   * documents. The whole session is recomputed on every revision change so
   * historical surface classifications fold consistently.
   */
  async #buildEntry(sessionId, snapshot, signal) {
    const loaded = await this.#coldLog(sessionId, signal)
    const documents = []
    const built = buildSessionEventSearchDocuments(loaded.header.id, loaded.events)
    for (const document of built) {
      if (signal?.aborted) throw abortError()
      const text = sanitizeFtsText(document.text)
      const tokens = await this.#oracle.tokens(text)
      documents.push({
        seq: document.seq,
        type: document.type,
        time: document.time,
        surface: document.surface,
        text,
        tokensLiteral: tokens.map(quoteTsvectorLexeme).join(' '),
      })
    }
    return {
      sessionId,
      revision: String(snapshot.revision),
      header: loaded.header,
      inheritedEventCount: loaded.inheritedEventCount,
      documents,
    }
  }

  /**
   * Build one session entry within the pass deadline and cancellation signal.
   * Returns {@linkcode BUDGET_EXCEEDED} when the budget expires mid-read;
   * cancellation rejects with an abort error.
   */
  async #buildWithinBudget(sessionId, snapshot, { signal, deadline }) {
    if (signal?.aborted) throw abortError()
    if (deadline !== undefined && Date.now() >= deadline) return BUDGET_EXCEEDED
    const controller = new AbortController()
    let timer
    let timedOut = false
    let removeAbort
    const budget = new Promise((_, reject) => {
      if (deadline !== undefined) {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          reject(BUDGET_EXCEEDED)
        }, Math.max(1, deadline - Date.now()))
        timer.unref?.()
      }
      if (signal !== undefined) {
        const onAbort = () => {
          controller.abort(signal.reason)
          reject(abortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
    try {
      return await Promise.race([
        this.#buildEntry(sessionId, snapshot, controller.signal),
        budget,
      ])
    } catch (error) {
      if (timedOut || error === BUDGET_EXCEEDED) return BUDGET_EXCEEDED
      throw error
    } finally {
      clearTimeout(timer)
      removeAbort?.()
    }
  }

  /** Whether a failed checkpoint's backoff window has elapsed (first observation retries immediately). */
  #coldReadRetryDue(sessionId) {
    const state = this.#coldReadRetries.get(sessionId)
    return state === undefined || Date.now() >= state.nextAttemptAt
  }

  /** Record one failed attempt; returns the running attempt count. */
  #recordColdReadFailure(sessionId) {
    const previous = this.#coldReadRetries.get(sessionId)?.count ?? 0
    const attempts = previous + 1
    this.#coldReadRetries.set(sessionId, {
      count: attempts,
      nextAttemptAt: Date.now() + this.#coldReadBackoffMs(attempts),
    })
    return attempts
  }

  /**
   * Exponential backoff for a failed cold read: one scan window doubled per
   * failed attempt, capped, so a persistently broken session settles into a
   * slow retry rhythm instead of a fixed-interval hot loop (#494 P1-6).
   */
  #coldReadBackoffMs(attempts) {
    const base = Math.max(1, this.#config.scanIntervalMs)
    return Math.min(COLD_RETRY_MAX_DELAY_MS, base * 2 ** (attempts - 1))
  }

  async #resolveLiveSessionIds() {
    if (this.#liveSessionIds === undefined) return []
    const value = typeof this.#liveSessionIds === 'function'
      ? await this.#liveSessionIds()
      : this.#liveSessionIds
    return [...(value ?? [])].map(String)
  }
}

/** PostgreSQL `tsvector`/`tsquery` lexeme byte ceiling (2046 bytes). */
export const TSVECTOR_MAX_LEXEME_BYTES = 2046

/**
 * Truncate a token to at most `maxBytes` bytes of valid UTF-8 without
 * splitting a code point. PostgreSQL rejects lexemes longer than 2046 bytes
 * ("word is too long") and rolls back the whole indexer batch (#458).
 * @param {string} token - token produced by the FTS5 tokenizer.
 * @param {number} [maxBytes] - byte ceiling (default 2046).
 * @returns {string} the original token, or its longest valid UTF-8 prefix within the ceiling.
 */
export function truncateTsvectorLexeme(token, maxBytes = TSVECTOR_MAX_LEXEME_BYTES) {
  if (Buffer.byteLength(token, 'utf8') <= maxBytes) return token
  let bytes = 0
  let end = 0
  for (const character of token) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    end += character.length
  }
  return token.slice(0, end)
}

/** Quote one lexeme for a `tsvector`/`tsquery` literal (byte-bounded, single quotes doubled). */
export function quoteTsvectorLexeme(token) {
  const bounded = truncateTsvectorLexeme(token)
  return `'${bounded.replaceAll("'", "''")}'`
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
}

function abortError(message = 'session search indexer aborted') {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

function waitAbortable(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
  })
}

function normalizeListing(listing) {
  if (Array.isArray(listing)) return { sessions: listing, bound: true }
  if (listing !== null && typeof listing === 'object') {
    const sessions = listing.sessions ?? listing.snapshots ?? []
    return { sessions, bound: listing.bound !== false }
  }
  throw new Error('session search indexer listSessions returned an unsupported listing')
}

/**
 * The PG-native `ctx.sessionQuery` backend (#448): the official
 * `SessionQueryEngine` seam with full-text search served from PostgreSQL.
 *
 * Shape of the backend:
 * - everything except `searchSessions` / `searchEvents` is inherited concrete
 *   behavior (reads, traces, filters keep the official live-preferred corpus
 *   semantics through the mounted `sessionPersistence`);
 * - a background indexer (src/indexer.js) maintains the disposable search
 *   read model: revision-difference scans, batches of 20 whole-session
 *   recomputes, documents + revision checkpoints + generation committed in
 *   one transaction behind an advisory lock, checkpoint rows as the resume
 *   point (interrupt/restart never re-reads completed sessions);
 * - search tokenization is produced by the real SQLite FTS5 `unicode61`
 *   tokenizer via `node:sqlite` (src/query/token-oracle.js), stored in a PG
 *   `tsvector` with a GIN index, so candidate recall is exact under the same
 *   segmentation the official provider uses;
 * - each search pulls GIN candidates (live sessions are excluded — their
 *   documents are derived in memory, live first), verifies and ranks them
 *   through a per-query in-memory FTS5 stage that replays the official
 *   pipeline (src/query/fts-stage.js), and pages with fingerprint+generation
 *   bound cursors;
 * - readiness is fail-closed: before the first full index pass completes (or
 *   with insufficient coverage) searches throw `SESSION_QUERY_INDEX_FAILED`
 *   with progress instead of returning a fabricated empty page. Once ready,
 *   searches never wait on cold-session rebuilds: active live sessions are
 *   served from memory (and excluded from the indexer's pending diff), while
 *   persisted sessions catch up in the background indexer. Inline sync is
 *   disabled by default and, when enabled, is bounded and best-effort. A live
 *   target for `searchEvents` is served from memory regardless, because its
 *   documents never depend on the index.
 *
 * NOTE on encapsulation: cordis exposes services through shadow proxies that
 * re-bind method receivers, so this class deliberately uses ordinary
 * (underscore-prefixed) properties instead of `#private` fields — the same
 * reason the shipped providers rely on compile-time `private`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionQueryEngine, {
  SessionQueryError,
  buildSessionEventSearchDocuments,
  readColdSessionLog,
} from '@deepseek-ai/dsh-session-query'
import { PgStore } from '../pool.js'
import { PgSearchIndexStorage } from '../search-index.js'
import { SessionSearchIndexer, quoteTsvectorLexeme } from '../indexer.js'
import { Fts5TokenOracle, sanitizeFtsText } from './token-oracle.js'
import {
  buildPgEventWhere,
  buildPgSessionWhere,
  buildStageEventWhere,
  buildStageSessionWhere,
  runVerificationStage,
  stagePhrase,
} from './fts-stage.js'
import {
  decodeCursor,
  encodeCursor,
  makeSnippet,
  normalizeEventRequest,
  normalizeSessionRequest,
  page,
  requestFingerprint,
} from './query-kit.js'
import { resolveQueryConfig } from './config.js'

export class PgSessionQueryEngine extends SessionQueryEngine {
  static inject = ['sessions', 'sessionProjections']

  /** Validated and defaulted backend configuration. */
  config
  _instance = randomUUID()
  _ready
  _closing
  _store
  _storage
  _oracle
  _indexer
  _persistenceBinding = { identity: Symbol(), service: undefined }
  _optionalPersistenceFiber
  _tail = Promise.resolve()
  _liveCache = new Map()

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - owning context; the service registers as `ctx.sessionQuery`.
   * @param {object} config - see {@linkcode resolveQueryConfig}.
   */
  constructor(ctx, config = {}) {
    const resolved = resolveQueryConfig(config)
    super(ctx, resolved)
    this.config = resolved
    this._logError = ctx.logger?.error?.bind(ctx.logger) ?? ((message) => { console.error(message) })
    this._optionalPersistenceFiber = ctx.inject(['sessionPersistence'], (childCtx) => {
      const service = childCtx.sessionPersistence
      const binding = { identity: Symbol(), service }
      this._persistenceBinding = binding
      childCtx.effect(() => () => {
        if (this._persistenceBinding === binding) this._persistenceBinding = { identity: Symbol(), service: undefined }
      }, 'sessionQueryPostgres.persistenceBinding')
    })
    ctx.effect(() => {
      return () => this._optionalPersistenceFiber.dispose()
    }, 'sessionQueryPostgres.optionalPersistence')
    const self = this
    ctx.effect(function* () { yield () => self.close() }, 'sessionQueryPostgres.close')
  }

  /** Mount-time start: base init, schema, oracle, background indexer. */
  async [Service.init]() {
    await super[Service.init]()
    await this.ensureStarted()
  }

  /** Idempotent runtime start (cordis init calls it; tests may call it directly). */
  ensureStarted() {
    this._ready ??= this._start()
    return this._ready
  }

  /**
   * Run one bounded indexer pass. Public seam for probes and ops tooling:
   * the loader's shadow proxy re-binds receivers and hides fields assigned
   * after construction, so `engine._indexer` is not reachable through
   * `ctx.sessionQuery` in a real composition.
   */
  runIndexerPass(options) {
    return this._indexer.runOnce(options)
  }

  async _start() {
    this._store = new PgStore(this.config)
    this._storage = new PgSearchIndexStorage(this._store, this.config.schema)
    this._oracle = new Fts5TokenOracle()
    await this._store.start()
    await this._storage.ensureSchema()
    await this._oracle.start()
    this._indexer = new SessionSearchIndexer({
      storage: this._storage,
      oracle: this._oracle,
      listSessions: async () => {
        const persistence = this._persistence()
        if (persistence === undefined) return { sessions: [], bound: false }
        return { sessions: await persistence.list(), bound: true }
      },
      liveSessionIds: () => this._liveSessionIds(),
      coldLog: (sessionId, signal) => {
        const persistence = this._persistence()
        if (persistence === undefined) throw new SessionQueryError('session search index requires a mounted sessionPersistence provider', 'SESSION_QUERY_INDEX_FAILED')
        return readColdSessionLog(persistence, sessionId, signal)
      },
      config: { batchSessions: this.config.indexer.batchSessions, scanIntervalMs: this.config.indexer.scanIntervalMs },
      log: (message) => this._logError(`[session-query-postgres] ${message}`),
    })
    if (this.config.indexer.enabled) this._indexer.start()
  }

  /** Cross-session full-text search, ranked and grouped like the official provider. */
  async searchSessions(request, exec) {
    const normalized = normalizeSessionRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async (searchSignal) => {
      await this.ensureStarted()
      await this._syncForSearch(searchSignal)
      assertNotAborted(searchSignal)
      const { records, liveById } = await this._corpusObservation(searchSignal)
      const generation = String((await this._storage.readState()).generation)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined ? 0 : decodeCursor(normalized.cursor, this._instance, 'sessions', fingerprint, generation)
      const rows = await this._stageRows({ scope: 'sessions', normalized, records, liveById, offset, signal: searchSignal })
      return page(rows, normalized.limit, (row) => this._sessionHit(row), (cursorOffset) => encodeCursor({
        version: 1,
        instance: this._instance,
        scope: 'sessions',
        fingerprint,
        generation,
        offset: cursorOffset,
      }), offset)
    })
  }

  /** Within-session full-text search with the target header bound. */
  async searchEvents(request, exec) {
    const normalized = normalizeEventRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async (searchSignal) => {
      await this.ensureStarted()
      const live = this.ctx.sessions.get(normalized.sessionId)
      if (live === undefined) {
        // Indexed corpus path: readiness gate + bounded inline sync apply.
        await this._syncForSearch(searchSignal)
      }
      assertNotAborted(searchSignal)
      const { records, liveById } = await this._corpusObservation(searchSignal)
      const record = records.find((entry) => entry.header.id === normalized.sessionId)
      if (record === undefined) throw notFound(normalized.sessionId)
      let generation
      let targetHeader
      if (record.live) {
        // Live targets never depend on the index (and stay servable during
        // the initial backfill); their cursor binds the live fingerprint.
        const liveEntry = liveById.get(normalized.sessionId)
        if (liveEntry === undefined) throw notFound(normalized.sessionId)
        targetHeader = structuredClone(record.header)
        generation = `live:${liveEntry.fingerprint}`
      } else {
        const indexed = await this._storage.indexedHeader(normalized.sessionId)
        if (indexed === undefined) {
          // The target came from the persistence listing, so the session
          // exists and is materialized; a missing checkpoint row means the
          // background indexer has not caught up yet — an index-lag condition,
          // never a fabricated SESSION_NOT_FOUND (#494 P2).
          throw indexLag(normalized.sessionId)
        }
        targetHeader = headerFromIndexedRow(normalized.sessionId, indexed)
        generation = `persisted:${indexed.revision}`
      }
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined ? 0 : decodeCursor(normalized.cursor, this._instance, 'events', fingerprint, generation)
      const rows = await this._stageRows({ scope: 'events', normalized, records, liveById, offset, targetSessionId: normalized.sessionId, signal: searchSignal })
      return {
        session: targetHeader,
        ...page(rows, normalized.limit, (row) => this._eventHit(row), (cursorOffset) => encodeCursor({
          version: 1,
          instance: this._instance,
          scope: 'events',
          fingerprint,
          generation,
          offset: cursorOffset,
        }), offset),
      }
    })
  }

  /** Teardown: stop the indexer, release the oracle and the pool. Idempotent. */
  close() {
    this._closing ??= (async () => {
      try { await this._indexer?.stop() } catch (error) { this._logError(`session-query-postgres indexer stop failed: ${describe(error)}`) }
      this._oracle?.close()
      try { await this._store?.end() } catch (error) { this._logError(`session-query-postgres pool shutdown failed: ${describe(error)}`) }
    })()
    return this._closing
  }

  // -- internals ------------------------------------------------------------

  _persistence() {
    return this._persistenceBinding.service
  }

  /** Ids of sessions currently held live in memory (served live-first). */
  _liveSessionIds() {
    const sessions = this.ctx.sessions.list() ?? []
    return new Set([...sessions].map((session) => String(session.id ?? session.header?.id)))
  }

  /**
   * Query-time synchronization, fail-closed on readiness:
   * - before the first full pass (`backfilling`) or with insufficient
   *   coverage refuse fast with progress — never wait for the whole library,
   *   never fabricate an empty page;
   * - once ready, never fail because cold persisted sessions are still
   *   catching up (the background indexer owns that work) and never count
   *   active live-session revision churn as pending;
   * - an explicitly configured inline sync (`maxInlineSyncSessions > 0`) is
   *   best-effort and time-budgeted; partial progress never fails the search.
   */
  async _syncForSearch(signal) {
    assertNotAborted(signal)
    const liveIds = [...this._liveSessionIds()]
    const state = await this._storage.readState()
    const coverage = await this._storage.readCoverage(liveIds)
    if (state === undefined || state.status !== 'ready') {
      throw indexNotReady(coverage)
    }
    if (coverage.totalSessions === 0 && liveIds.length === 0) throw indexNotReady(coverage)
    if (coverage.totalSessions > 0 && coverage.indexedSessions === 0) throw indexNotReady(coverage)
    const inlineSessions = this.config.indexer.maxInlineSyncSessions
    if (inlineSessions > 0) {
      try {
        await this._indexer.runOnce({
          maxSessions: inlineSessions,
          signal,
          timeBudgetMs: this.config.indexer.inlineSyncBudgetMs,
        })
      } catch (error) {
        if (signal?.aborted) throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
        // Inline sync is best-effort freshness; the background indexer and
        // the coverage gate own correctness. Keep evidence via the log.
        this._logError(`[session-query-postgres] inline search sync failed: ${describe(error)}`)
      }
    }
    assertNotAborted(signal)
  }

  /**
   * One corpus observation: logical records (live precedence + persisted
   * flags) plus live sessions' search documents keyed by content fingerprint
   * (recomputed only when the fingerprint moved, mirroring the official
   * provider's live temp-table reconcile).
   */
  async _corpusObservation(signal) {
    const records = await this.listSessions(signal)
    const liveById = new Map()
    for (const record of records) {
      if (!record.live) continue
      const session = this.ctx.sessions.get(record.header.id)
      if (session === undefined) continue // retired between listing and projection
      // Cheap change marker first (append-only logs cannot change content
      // without moving count / last seq / last time / header content), plus
      // the header object's identity — a wholesale session replacement yields
      // a fresh header object even when the cheap scalars tie. An unchanged
      // live session reuses its cached documents instead of deep-cloning and
      // re-serializing the whole log on every search (#494 P1-7).
      const snapshot = session.snapshotEvents()
      const last = snapshot.length > 0 ? snapshot[snapshot.length - 1] : undefined
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({
          header: session.header,
          inheritedEventCount: session.inheritedEventCount,
          count: snapshot.length,
          lastSeq: last?.seq ?? -1,
          lastTime: last?.time ?? -1,
          lastEvent: last === undefined ? '' : JSON.stringify(last),
        }))
        .digest('base64url')
      const cached = this._liveCache.get(record.header.id)
      if (cached?.fingerprint === fingerprint && cached.headerObject === session.header) {
        // `persisted` may have flipped (the session was flushed) even while
        // the documents themselves stayed identical.
        liveById.set(record.header.id, { ...cached, persisted: record.persisted })
        continue
      }
      const header = structuredClone(session.header)
      const headerObject = session.header
      const docs = buildSessionEventSearchDocuments(record.header.id, snapshot)
      for (const document of docs) document.text = sanitizeFtsText(document.text)
      liveById.set(record.header.id, {
        fingerprint,
        header,
        headerObject,
        inheritedEventCount: session.inheritedEventCount,
        documents: docs,
        persisted: record.persisted,
      })
    }
    // Drop cache entries for sessions that are no longer live.
    for (const id of [...this._liveCache.keys()]) {
      if (!liveById.has(id)) this._liveCache.delete(id)
    }
    for (const [id, entry] of liveById) this._liveCache.set(id, entry)
    return { records, liveById }
  }

  /**
   * Assemble the verification-stage rows (PG candidates + live documents)
   * and run the official-shaped FTS5 pipeline over them.
   */
  async _stageRows({ scope, normalized, records, liveById, offset, targetSessionId, signal }) {
    const tokens = await this._oracle.tokens(normalized.query)
    // An empty token phrase matches nothing (pinned empirically against the
    // same SQLite build the official provider uses).
    if (tokens.length === 0) return []

    const stageSessionWhere = buildStageSessionWhere(scope === 'events' ? [] : normalized.sessionFilters)
    const stageEventWhere = buildStageEventWhere(scope === 'events' ? normalized.filters : normalized.eventFilters)
    const liveIds = [...liveById.keys()]

    const rows = []
    const availability = scope === 'events' ? [] : normalized.sessionFilters.filter((filter) => filter.kind === 'availability')
    const liveOnly = availability.length > 0
      && availability.every((filter) => filter.values.length > 0 && filter.values.every((value) => value === 'live'))
    if (scope !== 'events' || !liveById.has(targetSessionId)) {
      // Indexed candidates: skip entirely when a live-only availability
      // filter demands it, or when the (live) target serves from memory.
      if (!liveOnly) {
        const pgSessionWhere = buildPgSessionWhere(normalized.sessionFilters ?? [])
        const pgEventWhere = buildPgEventWhere(scope === 'events' ? normalized.filters : normalized.eventFilters)
        const candidates = await this._storage.candidateDocuments(
          tokens.map(quoteTsvectorLexeme).join(' & '),
          liveIds,
          pgSessionWhere,
          pgEventWhere,
          { limit: this.config.maxCandidateDocuments, signal })
        for (const candidate of candidates) {
          rows.push({
            ...candidate,
            live: 0,
            persisted: 1,
          })
        }
      }
    }
    for (const [id, live] of liveById) {
      if (scope === 'events' && id !== targetSessionId) continue
      for (const document of live.documents) {
        rows.push({
          sessionId: id,
          seq: document.seq,
          type: document.type,
          time: document.time,
          surface: document.surface,
          text: document.text,
          version: live.header.version,
          createdAt: live.header.createdAt,
          cwd: live.header.cwd ?? null,
          parentSession: live.header.parentSession ?? null,
          seedLength: live.header.isSeeded === true ? live.inheritedEventCount : null,
          delegationDepth: live.header.delegationDepth ?? null,
          agentPreset: live.header.agentPreset ?? null,
          live: 1,
          persisted: live.persisted ? 1 : 0,
        })
      }
    }
    if (rows.length === 0) return []
    const raw = await runVerificationStage(rows, {
      phrase: stagePhrase(normalized.query),
      sessionWhere: stageSessionWhere,
      eventWhere: stageEventWhere,
      scope,
      sessionId: targetSessionId,
      limit: normalized.limit,
      offset,
    }, { signal })
    return raw.map((row) => ({
      ...row,
      live: row.live === 1,
      persisted: row.persisted === 1,
    }))
  }

  _sessionHit(row) {
    return {
      header: headerFromStageRow(row),
      live: row.live,
      persisted: row.persisted,
      bestMatch: this._eventHit(row),
    }
  }

  _eventHit(row) {
    return {
      sessionId: row.session_id,
      seq: SessionSeq(row.seq),
      type: row.type,
      time: row.time,
      surface: row.surface,
      snippet: makeSnippet(row.marked_text, this.config.snippetChars),
    }
  }

  /** Serialize search operations behind one tail promise (official parity). */
  async _serialized(signal, operation) {
    if (this._closing !== undefined) throw indexClosed()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const prior = this._tail
    this._tail = prior.then(() => gate, () => gate)
    try {
      await waitWithAbort(prior, signal)
    } catch (error) {
      release()
      throw error
    }
    if (this._closing !== undefined) {
      release()
      throw indexClosed()
    }
    const controller = new AbortController()
    const timeoutMs = this.config.queryTimeoutMs
    let timedOut = false
    let timer
    let onCallerAbort
    try {
      assertNotAborted(signal)
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          reject(new SessionQueryError(`session search timed out after ${timeoutMs}ms`, 'SESSION_QUERY_ABORTED'))
        }, timeoutMs)
        timer.unref?.()
      })
      const aborted = signal === undefined ? undefined : new Promise((_, reject) => {
        onCallerAbort = () => {
          controller.abort(signal.reason)
          reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
        }
        if (signal.aborted) onCallerAbort()
        else signal.addEventListener('abort', onCallerAbort, { once: true })
      })
      const task = Promise.resolve().then(() => operation(controller.signal))
      const races = aborted === undefined ? [task, timeout] : [task, timeout, aborted]
      try {
        return await Promise.race(races)
      } catch (error) {
        if (signal?.aborted) throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
        if (timedOut) throw new SessionQueryError(`session search timed out after ${timeoutMs}ms`, 'SESSION_QUERY_ABORTED')
        throw error
      }
    } finally {
      clearTimeout(timer)
      if (signal !== undefined && onCallerAbort !== undefined) signal.removeEventListener('abort', onCallerAbort)
      release()
    }
  }
}

/** Header projection from a verification-stage row (official `rowHeader`). */
function headerFromStageRow(row) {
  return {
    version: SESSION_FORMAT_VERSION,
    id: row.session_id,
    createdAt: row.created_at,
    ...(row.cwd === null || row.cwd === undefined ? {} : { cwd: row.cwd }),
    ...(row.parent_session === null || row.parent_session === undefined ? {} : { parentSession: row.parent_session }),
    isSeeded: row.seed_length !== null && row.seed_length !== undefined,
    ...(row.delegation_depth === null || row.delegation_depth === undefined ? {} : { delegationDepth: row.delegation_depth }),
    ...(row.agent_preset === null || row.agent_preset === undefined ? {} : { agentPreset: row.agent_preset }),
  }
}

/** Header projection from an indexed row (event-search target). */
function headerFromIndexedRow(id, indexed) {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: indexed.createdAt,
    ...(indexed.cwd === null ? {} : { cwd: indexed.cwd }),
    ...(indexed.parentSession === null ? {} : { parentSession: indexed.parentSession }),
    isSeeded: indexed.seedLength !== null,
    ...(indexed.delegationDepth === null ? {} : { delegationDepth: indexed.delegationDepth }),
    ...(indexed.agentPreset === null ? {} : { agentPreset: indexed.agentPreset }),
  }
}

function notFound(sessionId) {
  return new SessionQueryError(`session "${sessionId}" not found`, 'SESSION_QUERY_SESSION_NOT_FOUND')
}

function indexLag(sessionId) {
  return new SessionQueryError(
    `session "${sessionId}" is persisted but not indexed yet (background catch-up pending)`,
    'SESSION_QUERY_INDEX_FAILED')
}

function indexClosed() {
  return new SessionQueryError('session search index is closed', 'SESSION_QUERY_INDEX_FAILED')
}

function indexNotReady(coverage) {
  return new SessionQueryError(
    `session search index is not ready: indexing coverage insufficient (${coverage.indexedSessions}/${coverage.totalSessions} sessions indexed)`,
    'SESSION_QUERY_INDEX_FAILED')
}

function assertNotAborted(signal) {
  if (signal?.aborted) throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
}

function waitWithAbort(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error instanceof Error ? error : new Error('session-search dependency rejected with a non-Error value', { cause: error }))
    })
  })
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

export default PgSessionQueryEngine

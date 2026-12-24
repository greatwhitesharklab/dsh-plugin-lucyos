/**
 * Configuration for the PG-native sessionQuery service (#448).
 *
 * Connection/storage fields reuse the provider's resolver (same database and
 * schema namespace as the persistence tables); the query side adds page-size,
 * snippet, engine, and background-indexer knobs. Resolution is idempotent so
 * tests can pass an already-resolved config back through.
 */

import { resolveConfig, describeTarget } from '../config.js'

/** Defaults mirroring the official SQLite provider's page semantics. */
export const QUERY_DEFAULTS = {
  defaultLimit: 20,
  maxLimit: 100,
  snippetChars: 240,
  readWindowMax: 50,
  persistedReadConcurrency: 4,
  preparedSessionCacheSize: 5,
  queryTimeoutMs: 15_000,
  maxCandidateDocuments: 2000,
  indexer: {
    enabled: true,
    batchSessions: 20,
    scanIntervalMs: 2000,
    maxInlineSyncSessions: 0,
    inlineSyncBudgetMs: 1000,
  },
}

/**
 * Normalize and validate one query-service configuration.
 * @param {object} [options] - caller-supplied configuration (see provider
 *   resolveConfig for connection fields, plus the query knobs below).
 * @param {number} [options.defaultLimit] - default search page size.
 * @param {number} [options.maxLimit] - maximum search page size.
 * @param {number} [options.snippetChars] - snippet budget in code points.
 * @param {number} [options.readWindowMax] - readEvent window ceiling (engine base config).
 * @param {number} [options.persistedReadConcurrency] - base engine batch-read concurrency.
 * @param {number} [options.preparedSessionCacheSize] - base engine cold-read cache size.
 * @param {number} [options.queryTimeoutMs] - per-search budget; a slow search is
 *   cancelled and stops blocking queued searches.
 * @param {number} [options.maxCandidateDocuments] - ceiling on indexed candidate
 *   documents fetched per search (newest first); recall degrades past the cap
 *   instead of unbounded memory in the verification stage (#494 P1-7).
 * @param {boolean} [options.indexer.enabled] - run the background scan loop.
 * @param {number} [options.indexer.batchSessions] - sessions per batch commit (issue default 20).
 * @param {number} [options.indexer.scanIntervalMs] - idle delay between scans.
 * @param {number} [options.indexer.maxInlineSyncSessions] - best-effort sessions
 *   a search may index inline (0, the default, disables inline sync entirely so
 *   search never waits on cold-session rebuilds).
 * @param {number} [options.indexer.inlineSyncBudgetMs] - time budget for an
 *   enabled inline sync; partial progress never fails the search.
 * @returns {object} normalized configuration.
 */
export function resolveQueryConfig(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Postgres session query config must be an options object')
  }
  const base = resolveConfig(options)
  const config = {
    ...base,
    poolMax: options.poolMax ?? 4,
    defaultLimit: options.defaultLimit ?? QUERY_DEFAULTS.defaultLimit,
    maxLimit: options.maxLimit ?? QUERY_DEFAULTS.maxLimit,
    snippetChars: options.snippetChars ?? QUERY_DEFAULTS.snippetChars,
    readWindowMax: options.readWindowMax ?? QUERY_DEFAULTS.readWindowMax,
    persistedReadConcurrency: options.persistedReadConcurrency ?? QUERY_DEFAULTS.persistedReadConcurrency,
  preparedSessionCacheSize: options.preparedSessionCacheSize ?? QUERY_DEFAULTS.preparedSessionCacheSize,
  queryTimeoutMs: options.queryTimeoutMs ?? options.searchTimeoutMs ?? QUERY_DEFAULTS.queryTimeoutMs,
  maxCandidateDocuments: options.maxCandidateDocuments ?? QUERY_DEFAULTS.maxCandidateDocuments,
  indexer: resolveIndexerConfig(options.indexer ?? {}),
  }
  assertPositiveInteger('defaultLimit', config.defaultLimit)
  assertPositiveInteger('maxLimit', config.maxLimit)
  if (config.defaultLimit > config.maxLimit) throw new TypeError('defaultLimit must be less than or equal to maxLimit')
  assertPositiveInteger('snippetChars', config.snippetChars)
  if (!Number.isInteger(config.readWindowMax) || config.readWindowMax < 0) throw new TypeError('readWindowMax must be a non-negative integer')
  assertPositiveInteger('persistedReadConcurrency', config.persistedReadConcurrency)
  assertPositiveInteger('preparedSessionCacheSize', config.preparedSessionCacheSize)
  assertPositiveInteger('queryTimeoutMs', config.queryTimeoutMs)
  assertPositiveInteger('maxCandidateDocuments', config.maxCandidateDocuments)
  return config
}

function resolveIndexerConfig(options) {
  const config = {
    enabled: options.enabled ?? QUERY_DEFAULTS.indexer.enabled,
    batchSessions: options.batchSessions ?? QUERY_DEFAULTS.indexer.batchSessions,
    scanIntervalMs: options.scanIntervalMs ?? QUERY_DEFAULTS.indexer.scanIntervalMs,
    maxInlineSyncSessions: options.maxInlineSyncSessions ?? QUERY_DEFAULTS.indexer.maxInlineSyncSessions,
    inlineSyncBudgetMs: options.inlineSyncBudgetMs ?? QUERY_DEFAULTS.indexer.inlineSyncBudgetMs,
  }
  if (typeof config.enabled !== 'boolean') throw new TypeError('indexer.enabled must be a boolean')
  assertPositiveInteger('indexer.batchSessions', config.batchSessions)
  assertPositiveInteger('indexer.scanIntervalMs', config.scanIntervalMs)
  assertNonNegativeInteger('indexer.maxInlineSyncSessions', config.maxInlineSyncSessions)
  assertPositiveInteger('indexer.inlineSyncBudgetMs', config.inlineSyncBudgetMs)
  return config
}

function assertPositiveInteger(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`)
}

function assertNonNegativeInteger(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative safe integer`)
}

export { describeTarget }

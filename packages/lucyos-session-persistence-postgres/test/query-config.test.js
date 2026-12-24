/**
 * Regression (#466): query-side config defaults keep the search path
 * non-blocking — inline sync is off by default, and query timeout / inline
 * sync budgets are explicit, validated knobs.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { QUERY_DEFAULTS, resolveQueryConfig } from '../src/query/index.js'

test('query defaults disable inline sync and expose explicit time budgets', () => {
  const config = resolveQueryConfig({ connectionString: 'postgres://unused.invalid/db' })
  assert.equal(QUERY_DEFAULTS.indexer.maxInlineSyncSessions, 0)
  assert.equal(config.indexer.maxInlineSyncSessions, 0, 'search must not rebuild cold sessions inline by default')
  assert.equal(config.indexer.inlineSyncBudgetMs, 1000)
  assert.equal(config.queryTimeoutMs, 15_000)
  const overridden = resolveQueryConfig({
    connectionString: 'postgres://unused.invalid/db',
    queryTimeoutMs: 50,
    searchTimeoutMs: 60,
    indexer: { maxInlineSyncSessions: 2, inlineSyncBudgetMs: 25 },
  })
  assert.equal(overridden.queryTimeoutMs, 50)
  assert.equal(overridden.indexer.maxInlineSyncSessions, 2)
  assert.equal(overridden.indexer.inlineSyncBudgetMs, 25)
  assert.equal(resolveQueryConfig({ searchTimeoutMs: 60 }).queryTimeoutMs, 60)
  assert.throws(
    () => resolveQueryConfig({ indexer: { maxInlineSyncSessions: -1 } }),
    /maxInlineSyncSessions must be a non-negative safe integer/)
  assert.throws(
    () => resolveQueryConfig({ queryTimeoutMs: 0 }),
    /queryTimeoutMs must be a positive safe integer/)
})

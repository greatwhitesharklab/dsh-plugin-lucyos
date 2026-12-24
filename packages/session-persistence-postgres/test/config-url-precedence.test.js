/**
 * Regression pins (#494 P1-2/P1-3): the connection-string precedence actually
 * implemented by node-pg (a URL without a password swallows a discrete
 * `password` — URL parts always win), and the normalized config surface
 * (statementTimeoutMs default, applicationName validation).
 *
 * No server connection is needed: pg.Client resolves its parameters in the
 * constructor, and resolveConfig is a pure function.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { resolveConfig, describeTarget } from '../src/config.js'
import { resolveQueryConfig } from '../src/query/config.js'
import { CANDIDATE_FETCH_LIMIT } from '../src/search-index.js'

test('node-pg precedence: URL parts win, a passwordless URL swallows a discrete password', () => {
  // The documented semantics: connectionString is authoritative. This pin
  // fails loudly if a future node-pg changes the merge order (#494 P1-2).
  const client = new pg.Client({
    connectionString: 'postgres://alice@dbhost:5432/lucy',
    password: 'discrete-secret',
  })
  assert.equal(client.password, null, 'a passwordless URL must swallow the discrete password')
  assert.equal(client.user, 'alice')

  const override = new pg.Client({
    connectionString: 'postgres://alice:urlpw@dbhost:5432/lucy',
    password: 'discrete-secret',
  })
  assert.equal(override.password, 'urlpw', 'the URL password beats the discrete field')
})

test('resolveConfig: statementTimeoutMs defaults to 15s; discrete fields pass through untouched', () => {
  const config = resolveConfig({ host: 'dbhost', user: 'alice', database: 'lucy' })
  assert.equal(config.statementTimeoutMs, 15_000, 'the pool must carry a bounded statement timeout (#494)')
  assert.equal(config.connectionString, undefined)
  assert.equal(config.host, 'dbhost')
  assert.equal(config.applicationName, undefined, 'applicationName is optional; the pool applies its default')

  const named = resolveConfig({ applicationName: 'lucy-pg-probe' })
  assert.equal(named.applicationName, 'lucy-pg-probe')
  assert.throws(() => resolveConfig({ applicationName: '' }), /applicationName/)
  assert.throws(() => resolveConfig({ applicationName: 'x'.repeat(65) }), /applicationName/)
  assert.throws(() => resolveConfig({ statementTimeoutMs: 0 }), /statementTimeoutMs/)
})

test('resolveQueryConfig carries the statement timeout and the candidate ceiling', () => {
  const config = resolveQueryConfig({})
  assert.equal(config.statementTimeoutMs, 15_000, 'the query pool inherits the bounded statement timeout (#494)')
  assert.equal(config.maxCandidateDocuments, CANDIDATE_FETCH_LIMIT)
  assert.throws(() => resolveQueryConfig({ maxCandidateDocuments: 0 }), /maxCandidateDocuments/)
  assert.equal(resolveQueryConfig({ maxCandidateDocuments: 50 }).maxCandidateDocuments, 50)
})

test('describeTarget stays credential-free for URL and discrete configs', () => {
  const fromUrl = describeTarget(resolveConfig({ connectionString: 'postgres://alice:hunter2@dbhost:5432/lucy' }))
  assert.equal(fromUrl, 'alice@dbhost:5432/lucy')
  assert.ok(!fromUrl.includes('hunter2'))
})

/**
 * Regression (#448 follow-up): the query subpath entry uses `apply()`, so
 * Cordis does not automatically invoke `[Service.init]` on the manually
 * constructed engine. That skips the base `SessionQueryEngine` init which
 * registers `_listMetadata`, and the first `getListMetadata()` (new-session
 * path) throws `reading 'stateOf'`. Assert `apply(ctx)` performs that init
 * explicitly, without needing a live PostgreSQL server.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/query/index.js'
import { PgSessionQueryEngine } from '../src/query/engine.js'

test('apply(ctx) runs the base Service.init so list metadata is initialized', async () => {
  const ctx = new Context()
  ctx.sessions = { list: () => [], get: () => undefined }
  let registered = 0
  ctx.sessionProjections = {
    register: async () => {
      registered += 1
      return { stateOf: () => ({ blank: true, lastPromptAt: null }) }
    },
    getProjections: () => undefined,
  }
  const originalStart = PgSessionQueryEngine.prototype._start
  let starts = 0
  PgSessionQueryEngine.prototype._start = async function stubbedStart() {
    starts += 1
  }
  try {
    await apply(ctx, { connectionString: 'postgres://unused.invalid/db', indexer: { enabled: false } })
    const engine = ctx.sessionQuery
    assert.ok(engine instanceof PgSessionQueryEngine, 'apply did not register ctx.sessionQuery')
    assert.equal(registered, 1, 'base SessionQueryEngine[Service.init] must register the list-metadata projection')
    assert.equal(starts, 1, 'apply must still start the engine once')
    // Before the fix this throws "Cannot read properties of undefined (reading 'stateOf')".
    assert.deepEqual(engine.getListMetadata({}), { blank: true, lastPromptAt: null })
  } finally {
    PgSessionQueryEngine.prototype._start = originalStart
    await ctx.sessionQuery?.close?.().catch(() => {})
  }
})

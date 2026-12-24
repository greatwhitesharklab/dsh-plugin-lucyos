/**
 * `session/flush` listener seam suite (PG-free unit tests).
 *
 * Contract under test — the installed `@deepseek-ai/dsh-session-store`
 * `SessionStore.flush` (lib/index.js, `flush(session)`) collects the
 * `session/flush` listener snapshot, calls each callback, awaits every
 * returned promise, and throws the first rejection back to the flush caller.
 * The provider listener must therefore return the `handle.flush()` promise
 * instead of swallowing it. The caller side below mirrors that convention
 * exactly (cordis dispatch → allSettled → rethrow first rejection); the
 * write handle is injected as a stub, so no database is involved.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PostgresSessionPersistence } from '../src/persistence.js'
import { uniqueSchema } from './helpers.js'

const services = []

function makeMountedService() {
  const ctx = new Context()
  // The constructor wires listeners without dialing (only create/open/start
  // connect), so this suite runs with an inert connection string and closes
  // the never-connected pool afterwards.
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: 'postgresql://127.0.0.1:1/inert',
    schema: uniqueSchema(),
    poolMax: 2,
  })
  services.push(service)
  return { ctx, service }
}

/**
 * Capture the provider's error sink (`ctx.logger.error` — the service binds
 * it at construction — falling back to console.error), as in livewrite.test.js.
 */
function captureErrors(ctx) {
  const logged = []
  const sink = ctx.logger?.error
  const originalConsole = console.error
  if (typeof sink === 'function') {
    const original = sink.bind(ctx.logger)
    ctx.logger.error = (...parts) => { logged.push(parts.map(String).join(' ')); original(...parts) }
  }
  console.error = (...parts) => { logged.push(parts.map(String).join(' ')); originalConsole(...parts) }
  return {
    logged,
    restore() {
      console.error = originalConsole
      if (typeof sink === 'function') delete ctx.logger.error
    },
  }
}

/**
 * Caller side of the seam, mirroring `SessionStore.flush` in the installed
 * `@deepseek-ai/dsh-session-store` (lib/index.js `flush(session)`): collect
 * the listener snapshot through cordis dispatch, call each callback, await
 * every returned promise, and rethrow the first rejection to the caller.
 */
async function dispatchSessionFlush(ctx, session) {
  const callbacks = [...ctx.events.dispatch('emit', ['session/flush', session])]
  const results = await Promise.allSettled(callbacks.map(callback => callback(session)))
  const failure = results.find(result => result.status === 'rejected')
  if (failure !== undefined) throw failure.reason
  return callbacks.length > 0
}

test.after(async () => {
  await Promise.allSettled(services.map(service => service.close()))
})

test('session/flush propagates an injected handle flush failure to the caller', async () => {
  // The service binds its error sink at construction: capture BEFORE mounting,
  // as in livewrite.test.js.
  const ctx = new Context()
  const { logged, restore } = captureErrors(ctx)
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: 'postgresql://127.0.0.1:1/inert',
    schema: uniqueSchema(),
    poolMax: 2,
  })
  services.push(service)
  const id = SessionId(`flush-fail-unit-${Date.now()}`)
  const boom = new Error('injected flush failure')
  // Injected writer handle: the listener must route the rejection to the
  // flush caller, per the store seam contract.
  service.writers.set(id, { flush: () => Promise.reject(boom) })
  try {
    await assert.rejects(
      () => dispatchSessionFlush(ctx, { id }),
      (error) => error === boom,
    )
  } finally {
    restore()
  }
  // The tagged log line stays as evidence alongside the propagation.
  assert.ok(
    logged.some(line => line.includes('PostgreSQL persistence flush failed') && line.includes(id)),
    `the flush failure was not logged: ${JSON.stringify(logged)}`,
  )
})

test('session/flush returns the handle flush promise and resolves the caller only after it settles', async () => {
  const { ctx, service } = makeMountedService()
  const id = SessionId(`flush-ok-unit-${Date.now()}`)
  let settled = false
  let flushCalls = 0
  service.writers.set(id, {
    flush: () => new Promise(resolve => {
      flushCalls += 1
      setTimeout(() => { settled = true; resolve() }, 20)
    }),
  })
  const handled = await dispatchSessionFlush(ctx, { id })
  assert.equal(handled, true, 'the routed writer should be flushed by the barrier')
  assert.equal(flushCalls, 1)
  assert.equal(settled, true,
    'the caller resolved before handle.flush() settled: the listener did not return the promise')
})

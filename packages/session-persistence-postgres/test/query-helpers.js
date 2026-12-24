/**
 * Shared fixtures for the PG-native sessionQuery tests (#448): legal text
 * events, a fully-mounted harness context (PostgreSQL provider + PG query
 * engine over a minimal fake session registry), and an official
 * `SqliteSessionQueryEngine` twin for differential tests.
 *
 * The live-session registry is a plain object because the real SessionStore's
 * construction stack (sessionData service, prepare/enter/announce) is far
 * heavier than search tests need; the engine only consumes `list`, `get`,
 * `header`, `snapshotEvents`, and `inheritedEventCount` from it.
 */

import { Context } from '@deepseek-ai/cordis'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as providerApply } from '../src/index.js'
import { apply as queryApply } from '../src/query/index.js'
import { requirePg, uniqueSchema } from './helpers.js'

export { requirePg, uniqueSchema, SessionId, SESSION_FORMAT_VERSION }

/** A legal user/message event carrying first-party text. */
export function messageEvent(text, seq, time = 1_766_000_000_000 + seq) {
  return {
    type: 'user/message',
    seq,
    time,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }
}

/** A contiguous run of text events starting at seq 0. */
export function textRun(texts) {
  return texts.map((text, index) => messageEvent(text, index))
}

/** Minimal live-session stand-in exposing exactly what the query seam reads. */
export function fakeLiveSession(id, { texts, createdAt = 1_766_000_000_000, cwd = '/tmp/pg-query-test' } = {}) {
  const header = { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt, cwd, isSeeded: false }
  const events = textRun(texts ?? [])
  return {
    id: header.id,
    header,
    inheritedEventCount: 0,
    seq: events.length,
    snapshotEvents: () => events.map((event) => structuredClone(event)),
    readonlyView: () => ({ header, events: [...events], inheritedEventCount: 0 }),
  }
}

/** Fake projection registry: the engine only registers the list-metadata projection. */
function fakeProjectionRegistry() {
  return {
    register: async () => ({ stateOf: () => ({ blank: true, lastPromptAt: null }) }),
    getProjections: () => undefined,
  }
}

/**
 * Mount a full query-test context over a fake live-session registry.
 * `live` describes live sessions (id → {texts, createdAt?, cwd?}); their
 * headers must stay compatible with any persisted session of the same id.
 * `persistence: false` omits the provider row (unbound persistence regression);
 * `query` overrides query-service config (e.g. `queryTimeoutMs`).
 * @returns {Promise<{ctx, persistence, engine, sessions, close}>}
 */
export async function mountQueryContext({ connection, schema, live = {}, indexer = {}, query = {}, persistence = true } = {}) {
  const ctx = new Context()
  const sessions = new Map()
  ctx.sessions = {
    list: () => [...sessions.values()],
    get: (id) => sessions.get(String(id)),
  }
  ctx.sessionProjections = fakeProjectionRegistry()
  if (persistence) await providerApply(ctx, { connectionString: connection, schema, poolMax: 4 })
  await queryApply(ctx, {
    connectionString: connection,
    schema,
    poolMax: 4,
    ...query,
    indexer: { enabled: false, scanIntervalMs: 20, ...indexer },
  })
  for (const [id, spec] of Object.entries(live)) {
    sessions.set(id, fakeLiveSession(id, spec))
  }
  return {
    ctx,
    persistence: ctx.sessionPersistence,
    engine: ctx.sessionQuery,
    sessions,
    /** Add (or replace) one live session after mount. */
    addLive(id, spec = {}) {
      sessions.set(id, fakeLiveSession(id, spec))
    },
    async close() {
      await ctx.sessionQuery.close().catch(() => {})
      await ctx.sessionPersistence?.close?.().catch(() => {})
    },
  }
}

/**
 * Mount the official SQLite engine on its own context over the SAME
 * PostgreSQL persistence (persisted corpus only — no live sessions), for
 * differential tests. Returns the engine and its cleanup.
 */
export async function mountOfficialTwin({ connection, schema } = {}) {
  const ctx = new Context()
  ctx.sessions = { list: () => [], get: () => undefined }
  ctx.sessionProjections = fakeProjectionRegistry()
  await providerApply(ctx, { connectionString: connection, schema, poolMax: 2 })
  const directory = mkdtempSync(join(tmpdir(), 'pg448-official-'))
  const engine = new SessionQuerySqlite(ctx, { path: join(directory, 'official-index.db') })
  return {
    ctx,
    engine,
    async close() {
      await engine.close().catch(() => {})
      await ctx.sessionPersistence.close().catch(() => {})
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

/** Deterministic retry until `fn` returns truthy or the deadline passes. */
export async function until(fn, deadlineMs = 5_000) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > deadlineMs) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Build a current-format persistence header for one fresh session. */
export function queryHeader(id, overrides = {}) {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 1_766_000_000_000,
    cwd: '/tmp/pg-query-test',
    isSeeded: false,
    ...overrides,
  }
}

/** Persist one session with the given texts through the provider. */
export async function seedPersistedSession(persistence, id, texts, overrides = {}) {
  const handle = await persistence.create(queryHeader(id, overrides))
  await handle.append(textRun(texts))
  await handle.flush()
  await handle.close()
  return id
}

/** Return the rejection of `promise` (or null when it resolved). */
export function errorOf(promise) {
  return promise.then(
    () => null,
    (error) => error,
  )
}

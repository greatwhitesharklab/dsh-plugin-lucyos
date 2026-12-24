/**
 * Shared test fixtures: connection resolution, per-file schema isolation, and
 * legal SessionEvent factories that pass `adoptSessionEvent` validation.
 */

import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import pg from 'pg'

/** Test connection string; provisioned by scripts/provision-pg.sh. */
export function testConnection() {
  return process.env.DSH_PG_PROTO_TEST_CONNECTION ?? null
}

/** Skip helper: only run when a disposable database is configured. */
export function requirePg(t) {
  const connection = testConnection()
  if (connection === null) {
    t.skip('DSH_PG_PROTO_TEST_CONNECTION is not set; provision a database with scripts/provision-pg.sh')
    return null
  }
  return connection
}

/** One unique schema per test file, so suites never collide. */
export function uniqueSchema() {
  return `pgsp_t_${Date.now().toString(36)}_${randomUUID().slice(0, 8).replaceAll('-', '')}`
}

/**
 * Drop a schema and end a pool; safe to call from `after()`.
 * @param {pg.Pool} pool - the test pool.
 * @param {string} schema - schema created for the file.
 */
export async function dropSchemaAndClose(pool, schema) {
  const client = new pg.Client({ connectionString: testConnection() })
  try {
    await client.connect()
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    try { await client.end() } catch { /* already closed */ }
  }
  await pool.end()
}

/** Raw pool for direct SQL fixtures (corruption, tombstones, revisions). */
export function rawPool(connectionString) {
  return new pg.Pool({ connectionString, max: 2 })
}

/** A current-format header for one fresh session. */
export function makeHeader(id, overrides = {}) {
  return {
    version: 4,
    id,
    createdAt: 1_766_000_000_000,
    cwd: '/tmp/pg-proto',
    isSeeded: false,
    ...overrides,
  }
}

/** A legal non-surface event (turn/start) at `seq`. */
export function turnStart(seq, turn = seq) {
  return { type: 'turn/start', seq, time: 1_766_000_000_000 + seq, data: { turn } }
}

/** A legal non-surface event (turn/end, completed) at `seq`. */
export function turnEnd(seq, turn = seq - 1) {
  return { type: 'turn/end', seq, time: 1_766_000_000_000 + seq, data: { turn, reason: { kind: 'completed' } } }
}

/** The fork-inherited cut marker. */
export function endSeed(seq) {
  return { type: 'session/end-seed', seq, time: 1_766_000_000_000 + seq, data: { inherited: true } }
}

/** Build a contiguous run of legal events starting at `startSeq`. */
export function run(startSeq, count) {
  const events = []
  for (let index = 0; index < count; index++) {
    const seq = startSeq + index
    events.push(index % 2 === 0 ? turnStart(seq, seq / 2) : turnEnd(seq, (seq - 1) / 2))
  }
  return events
}

/** Assert `error` is an instance of `cls` and mention `fragment` (when given). */
export function assertKind(error, cls, fragment) {
  assert.ok(error instanceof cls, `expected ${cls.name}, got ${error?.constructor?.name}: ${String(error)}`)
  if (fragment !== undefined) {
    assert.ok(String(error.message).includes(fragment), `message ${JSON.stringify(String(error.message))} should include ${JSON.stringify(fragment)}`)
  }
  return true // for assert.rejects validation functions
}

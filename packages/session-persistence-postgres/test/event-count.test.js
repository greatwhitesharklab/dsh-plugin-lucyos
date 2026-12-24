/**
 * Event count regression tests for issue #472.
 *
 * The storage probe used to run `SELECT count(*) FROM pgsp_event`, a full scan
 * of the ~640k-row event table (1.35s in the pg-perf-report). The probe now
 * reads `SUM(pgsp_session.next_seq)`, which is the per-session event count
 * maintained in the same transaction as the event rows. These tests pin:
 *   1. consistency after append / materialize / fork / rollback / delete;
 *   2. the probe stays in the sub-50ms range with 1.6k sessions / 640k events.
 *
 * Requires a disposable PostgreSQL database (DSH_PG_PROTO_TEST_CONNECTION,
 * see scripts/provision-pg.sh); skips cleanly otherwise.
 */

import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'

import { schemaStatements } from '../src/schema.js'
import { PostgresSessionPersistence } from '../src/persistence.js'
import {
  dropSchemaAndClose,
  endSeed,
  makeHeader,
  rawPool,
  requirePg,
  run,
  turnStart,
  uniqueSchema,
} from './helpers.js'

/**
 * Byte-mirror of the host probe's event-count query
 * (`lib/resources/storage-pg-probe.js` `probePgStore`): the global event
 * total is `SUM(pgsp_session.next_seq)`, never a full `pgsp_event` scan.
 * This subpackage must stay self-contained (its tests may not reach into the
 * host `lib/` tree — #494 P1-4), so the query is mirrored here; the probe
 * itself (SQL shape, fail-soft behavior) is pinned by the host unit test
 * `test/unit/storage-pg-probe.test.js`.
 */
async function probeEventCount(pool, schema) {
  const result = await pool.query(`SELECT COALESCE(SUM(next_seq), 0)::bigint AS n FROM ${schema}.pgsp_session`)
  return Number(result.rows[0].n)
}

async function readCounts(pool, schema) {
  const exact = await pool.query(`SELECT COUNT(*)::bigint AS n FROM ${schema}.pgsp_event`)
  const summed = await pool.query(
    `SELECT COALESCE(SUM(next_seq), 0)::bigint AS n FROM ${schema}.pgsp_session`)
  const probe = await probeEventCount(pool, schema)
  return {
    exact: Number(exact.rows[0].n),
    summed: Number(summed.rows[0].n),
    probe,
  }
}

function assertCounts(counts, expected) {
  assert.equal(counts.exact, expected, 'exact pgsp_event count')
  assert.equal(counts.summed, expected, 'SUM(pgsp_session.next_seq)')
  assert.equal(counts.probe, expected, 'mirrored probe event count')
}

test('event count stays consistent across append, materialize, fork, rollback and delete', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const pool = rawPool(connection)
  const ctx = new Context()
  const service = new PostgresSessionPersistence(ctx, {
    connectionString: connection,
    schema,
    liveBatchDelayMs: 20,
    liveBatchMaxEvents: 64,
    poolMax: 8,
  })
  try {
    const parentId = SessionId(`evc-parent-${Date.now()}`)
    const handle = await service.create(makeHeader(parentId))
    await handle.append(run(0, 4))
    await handle.flush()
    assertCounts(await readCounts(pool, schema), 4)

    // Flushing an empty created session only materializes it; the count stays.
    const emptyId = SessionId(`evc-empty-${Date.now()}`)
    const empty = await service.create(makeHeader(emptyId))
    await empty.flush()
    assertCounts(await readCounts(pool, schema), 4)

    await handle.append(run(4, 3))
    await handle.flush()
    assertCounts(await readCounts(pool, schema), 7)

    // Copying fork: writes the inherited prefix + marker + child event in one transaction.
    const childId = SessionId(`evc-child-${Date.now()}`)
    const childEvents = [...run(0, 2), endSeed(2), turnStart(3)]
    const child = await service.create(
      makeHeader(childId, { isSeeded: true, parentSession: parentId }),
      { inheritedEventCount: 2, parentSource: { sessionId: parentId, endSeq: 2, events: childEvents } },
    )
    assertCounts(await readCounts(pool, schema), 11)

    // A rolled-back append transaction leaves events, next_seq and the probe count unchanged.
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const segment = await client.query(
        `INSERT INTO ${schema}.pgsp_segment (session_id, start_seq, end_seq, event_count)
         VALUES ($1, 7, 8, 1) RETURNING segment_no`, [parentId])
      await client.query(
        `INSERT INTO ${schema}.pgsp_event (session_id, seq, segment_no, payload)
         VALUES ($1, 7, $2, '{}')`, [parentId, segment.rows[0].segment_no])
      await client.query(
        `UPDATE ${schema}.pgsp_session SET next_seq = 8 WHERE id = $1`, [parentId])
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }
    assertCounts(await readCounts(pool, schema), 11)

    await child.close()
    await empty.close()

    // Deleting a session cascades its events; the session row (and its next_seq) disappears too.
    await pool.query(`DELETE FROM ${schema}.pgsp_session WHERE id = $1`, [childId])
    assertCounts(await readCounts(pool, schema), 7)

    await handle.close()
  } finally {
    try { await service.close() } catch { /* best effort in test cleanup */ }
    await dropSchemaAndClose(pool, schema)
  }
})

test('probe event count stays under 50ms with 1.6k sessions and 640k events', async (t) => {
  const connection = requirePg(t)
  if (connection === null) return
  const schema = uniqueSchema()
  const pool = rawPool(connection)
  try {
    const client = await pool.connect()
    try {
      for (const statement of schemaStatements(schema)) await client.query(statement)
      await client.query(`
        INSERT INTO ${schema}.pgsp_session (id, version, header, next_seq, materialized)
        SELECT 'perf-' || g, 4, '{"id":"perf"}', 400, TRUE
        FROM generate_series(1, 1600) g`)
      await client.query(`
        INSERT INTO ${schema}.pgsp_segment (session_id, start_seq, end_seq, event_count)
        SELECT id, 0, 400, 400 FROM ${schema}.pgsp_session`)
      await client.query(`
        INSERT INTO ${schema}.pgsp_event (session_id, seq, segment_no, payload)
        SELECT s.id, gs.g - 1, seg.segment_no, '{}'
        FROM ${schema}.pgsp_session s
        JOIN ${schema}.pgsp_segment seg ON seg.session_id = s.id
        CROSS JOIN generate_series(1, 400) AS gs(g)`)
      await client.query(`ANALYZE ${schema}.pgsp_session`)
      await client.query(`ANALYZE ${schema}.pgsp_event`)
    } finally {
      client.release()
    }

    const index = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'pgsp_session_next_seq_idx'`,
      [schema])
    assert.equal(index.rowCount, 1, 'next_seq covering index exists')

    const countStarted = performance.now()
    const exact = await pool.query(`SELECT COUNT(*)::bigint AS n FROM ${schema}.pgsp_event`)
    const countMs = performance.now() - countStarted

    const probeStarted = performance.now()
    const probe = await probeEventCount(pool, schema)
    const probeMs = performance.now() - probeStarted

    assert.equal(Number(exact.rows[0].n), 640000)
    assert.equal(probe, 640000)
    t.diagnostic(`full count(*) ${countMs.toFixed(1)}ms -> probe ${probeMs.toFixed(1)}ms`)
    assert.ok(probeMs < 50, `probe took ${probeMs.toFixed(1)}ms; target <50ms (full count(*) ${countMs.toFixed(1)}ms)`)
  } finally {
    await dropSchemaAndClose(pool, schema)
  }
})

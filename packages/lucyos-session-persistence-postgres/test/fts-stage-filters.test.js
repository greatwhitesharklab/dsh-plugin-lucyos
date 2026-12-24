/**
 * Regression pins (#494 P0): range filters compile to plain numeric
 * comparisons — never `CAST(column AS INTEGER)`, which overflows on
 * PostgreSQL for millisecond epoch timestamps (bigint → int4 "integer out of
 * range") and must stay a native bigint/number comparison on both sides
 * (PG candidates and the in-memory SQLite stage, which stores exact JS
 * numbers). Pure unit tests; no server needed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPgEventWhere,
  buildPgSessionWhere,
  buildStageEventWhere,
  buildStageSessionWhere,
  runVerificationStage,
} from '../src/query/fts-stage.js'

const CREATED_AT_FILTER = [{ kind: 'created-at', from: 1_766_000_000_000, to: 1_766_000_100_000 }]
const TIME_FILTER = [{ kind: 'time', from: 1_766_000_000_000 + 5, to: 1_766_000_000_000 + 9 }]
const SEQ_FILTER = [{ kind: 'seq', from: 0, to: 3 }]

test('stage session where compiles created-at ranges without CAST and binds the raw numbers', () => {
  const where = buildStageSessionWhere(CREATED_AT_FILTER)
  assert.equal(where.sql, 'created_at >= ? AND created_at <= ?')
  assert.deepEqual(where.params, [1_766_000_000_000, 1_766_000_100_000])
  assert.ok(!/CAST/i.test(where.sql), 'no CAST: millisecond values must compare natively')
})

test('stage event where compiles time/seq ranges without CAST', () => {
  const where = buildStageEventWhere([...TIME_FILTER, ...SEQ_FILTER])
  assert.equal(where.sql, 'time >= ? AND time <= ? AND seq >= ? AND seq <= ?')
  assert.ok(!/CAST/i.test(where.sql))
  assert.deepEqual(where.params, [
    1_766_000_000_005, 1_766_000_000_009,
    0, 3,
  ])
})

test('PG-side fragments keep plain bigint comparisons and correct $n numbering', () => {
  const sessionWhere = buildPgSessionWhere([
    { kind: 'created-at', from: 1_766_000_000_000, to: 1_766_000_100_000 },
    { kind: 'cwd', values: ['/w'] },
    { kind: 'availability', values: ['persisted'] },
  ])
  assert.ok(!/CAST\s*\(\s*i\./i.test(sessionWhere.sql), 'PG range predicates must not CAST bigint to int4 (#494 P0)')
  assert.ok(sessionWhere.sql.includes('i.created_at >= $1'))
  assert.ok(sessionWhere.sql.includes('i.created_at <= $2'))
  assert.ok(sessionWhere.sql.includes('i.cwd IN ($3)'))
  assert.ok(!sessionWhere.sql.includes('availability'), 'availability is re-applied by the stage, not pushed to PG')

  const eventWhere = buildPgEventWhere([...TIME_FILTER, { kind: 'type', values: ['user/message'] }])
  assert.ok(!/CAST/i.test(eventWhere.sql))
  assert.ok(eventWhere.sql.includes('d.time >= $1'))
  assert.ok(eventWhere.sql.includes('d.time <= $2'))
  assert.ok(eventWhere.sql.includes('d.type IN ($3)'))
  assert.deepEqual(eventWhere.params, [1_766_000_000_005, 1_766_000_000_009, 'user/message'])
})

test('the SQLite stage compares stored JS numbers natively across the epoch-millisecond boundary', async () => {
  // One row inside the range, one outside; `to` sits past 2**31 so a 32-bit
  // CAST would corrupt the comparison.
  const rows = [
    {
      text: 'needle inside', sessionId: 'in', seq: 0, type: 'user/message',
      time: 1_766_000_000_005, surface: 'current', live: 0, persisted: 1,
      version: 4, createdAt: 1_766_000_000_000, cwd: '/w', parentSession: null,
      seedLength: null, delegationDepth: null, agentPreset: null,
    },
    {
      text: 'needle outside', sessionId: 'out', seq: 0, type: 'user/message',
      time: 1_799_000_000_000, surface: 'current', live: 0, persisted: 1,
      version: 4, createdAt: 1_799_000_000_000, cwd: '/w', parentSession: null,
      seedLength: null, delegationDepth: null, agentPreset: null,
    },
  ]
  const staged = await runVerificationStage(rows, {
    phrase: '"needle"',
    sessionWhere: buildStageSessionWhere(CREATED_AT_FILTER),
    eventWhere: buildStageEventWhere(TIME_FILTER),
    scope: 'sessions',
    limit: 10,
    offset: 0,
  })
  assert.deepEqual(staged.map((row) => row.session_id), ['in'],
    'the created-at range must admit only the in-range session (native numeric comparison)')
  // The stage itself yields rows whose epoch-ms values stay intact.
  assert.equal(staged[0].time, 1_766_000_000_005)
  assert.equal(staged[0].created_at, 1_766_000_000_000)
})

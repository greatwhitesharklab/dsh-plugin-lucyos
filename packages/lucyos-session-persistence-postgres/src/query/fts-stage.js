/**
 * In-memory FTS5 verification stage for the PG sessionQuery backend (#448).
 *
 * PG's GIN index only proposes candidates (an AND over the query's exact
 * unicode61 tokens is a superset of any phrase match). This stage drops the
 * candidates into a per-query in-memory FTS5 table — the same SQLite engine
 * and tokenizer the official provider uses — and replays the official
 * pipeline verbatim: one quoted phrase MATCH, `highlight()` markers around
 * every match, `match_count` counted from the marker bytes, the official
 * ranking (`match_count DESC, document_length ASC, time DESC, seq DESC`,
 * sessions partitioned by their strongest event), caller filters as outer
 * WHERE clauses, and one-row lookahead pagination.
 *
 * The result is that final ordering, grouping, excerpts, and phrase
 * semantics are byte-identical to the official SQLite provider; PG only
 * decides which documents enter the stage.
 */

import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { yieldToEventLoop } from '../storage-helpers.js'
import { openFtsStageDb } from './token-oracle.js'
import { HIGHLIGHT_END, HIGHLIGHT_START, quoteFtsData } from './query-kit.js'

/** SQLite planner budget the official provider enforces on outer predicates. */
const FTS5_OUTER_PREDICATE_COUNT = 14

/** Rows per stage-insert chunk: bounded synchronous work, then a yield (#451, #494). */
const STAGE_INSERT_CHUNK = 256

/** UNINDEXED metadata columns of the per-query FTS5 table. */
const STAGE_COLUMNS = [
  'session_id UNINDEXED',
  'seq UNINDEXED',
  'type UNINDEXED',
  'time UNINDEXED',
  'surface UNINDEXED',
  'codepoint_length UNINDEXED',
  'live UNINDEXED',
  'persisted UNINDEXED',
  'version UNINDEXED',
  'created_at UNINDEXED',
  'cwd UNINDEXED',
  'parent_session UNINDEXED',
  'seed_length UNINDEXED',
  'delegation_depth UNINDEXED',
  'agent_preset UNINDEXED',
]

/**
 * One verification-stage run over a fresh in-memory database.
 * @param {Array<object>} rows - candidate/live document rows with header metadata.
 * @param {object} plan - { phrase, sessionWhere, eventWhere, scope, sessionId?, limit, offset }.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - cancel while staging candidates.
 * @returns {Promise<Array<object>>} raw stage rows (marked_text, match_count, metadata).
 */
export async function runVerificationStage(rows, plan, { signal } = {}) {
  const db = await openFtsStageDb(STAGE_COLUMNS)
  try {
    const insert = db.prepare(`
      INSERT INTO docs (text, session_id, seq, type, time, surface, codepoint_length,
                        live, persisted, version, created_at, cwd, parent_session,
                        seed_length, delegation_depth, agent_preset)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    // Chunked so a large candidate page cannot monopolize the turn; the
    // search timeout/abort signal is honored between chunks.
    for (let start = 0; start < rows.length; start += STAGE_INSERT_CHUNK) {
      signal?.throwIfAborted()
      for (const row of rows.slice(start, start + STAGE_INSERT_CHUNK)) {
        insert.run(
          row.text, row.sessionId, row.seq, row.type, row.time, row.surface,
          Array.from(row.text).length,
          row.live ? 1 : 0, row.persisted ? 1 : 0,
          row.version, row.createdAt, row.cwd ?? null, row.parentSession ?? null,
          row.seedLength ?? null, row.delegationDepth ?? null, row.agentPreset ?? null)
      }
      if (start + STAGE_INSERT_CHUNK < rows.length) await yieldToEventLoop()
    }
    if (plan.scope === 'events') return queryEvents(db, plan)
    return querySessions(db, plan)
  } finally {
    db.close()
  }
}

/**
 * Cross-session search: the strongest event per session, ranked and paged
 * exactly like the official `_querySessions`.
 */
function querySessions(db, plan) {
  const where = [plan.sessionWhere.sql, plan.eventWhere.sql].filter(Boolean).join(' AND ')
  const bindings = [
    ...selectedDocumentsParams(plan.phrase),
    ...plan.sessionWhere.params,
    ...plan.eventWhere.params,
    plan.limit + 1,
    plan.offset,
  ]
  assertBindingCount(bindings.length)
  return db.prepare(`
    ${selectedDocumentsSql()},
    filtered AS (
      SELECT * FROM matched ${where.length === 0 ? '' : `WHERE ${where}`}
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY session_id
        ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
      ) AS event_rank
      FROM filtered
    )
    SELECT * FROM ranked
    WHERE event_rank = 1
    ORDER BY match_count DESC, document_length ASC, time DESC, session_id ASC, seq DESC
    LIMIT ? OFFSET ?
  `).all(...bindings)
}

/**
 * Within-session search: matching events in the official `_queryEvents`
 * shape (the target binds through the outer WHERE, not a partition).
 */
function queryEvents(db, plan) {
  const where = ['session_id = ?', plan.eventWhere.sql].filter(Boolean).join(' AND ')
  const bindings = [
    ...selectedDocumentsParams(plan.phrase),
    plan.sessionId,
    ...plan.eventWhere.params,
    plan.limit + 1,
    plan.offset,
  ]
  assertBindingCount(bindings.length)
  return db.prepare(`
    ${selectedDocumentsSql()}
    SELECT * FROM matched
    WHERE ${where}
    ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
    LIMIT ? OFFSET ?
  `).all(...bindings)
}

/** The official candidates → matched CTE pair (highlight + marker count). */
function selectedDocumentsSql() {
  return `WITH candidates AS (
      SELECT
        session_id,
        CAST(seq AS INTEGER) AS seq,
        type,
        CAST(time AS INTEGER) AS time,
        surface,
        live,
        persisted,
        version,
        CAST(created_at AS INTEGER) AS created_at,
        cwd,
        parent_session,
        seed_length,
        delegation_depth,
        agent_preset,
        highlight(docs, 0, ?, ?) AS marked_text,
        CAST(codepoint_length AS INTEGER) AS document_length
      FROM docs
      WHERE docs MATCH ?
    ), matched AS (
      SELECT *,
        (
          length(CAST(marked_text AS BLOB))
          - length(CAST(replace(marked_text, ?, '') AS BLOB))
        ) / ? AS match_count
      FROM candidates
    )`
}

function selectedDocumentsParams(phrase) {
  return [
    HIGHLIGHT_START,
    HIGHLIGHT_END,
    phrase,
    HIGHLIGHT_START,
    Buffer.byteLength(HIGHLIGHT_START, 'utf8'),
  ]
}

/** Compile logical-session predicates against stage columns. */
export function buildStageSessionWhere(filters) {
  const clauses = []
  const params = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'id': addList(clauses, params, 'session_id', filter.values); break
      case 'cwd': addNullableList(clauses, params, 'cwd', filter.values); break
      case 'created-at': addRange(clauses, params, 'created_at', filter); break
      case 'parent': addNullableList(clauses, params, 'parent_session', filter.values); break
      case 'availability': {
        const availability = [...new Set(filter.values)]
        if (availability.length === 0) clauses.push('0')
        else if (availability.length === 1) {
          const value = availability[0]
          switch (value) {
            case 'live': clauses.push('live = 1'); break
            case 'persisted': clauses.push('persisted = 1'); break
            default: unknownAvailability(value)
          }
        }
        break
      }
      default: unknownFilter(filter)
    }
  }
  assertPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/** Compile event metadata predicates against stage columns. */
export function buildStageEventWhere(filters) {
  const clauses = []
  const params = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'seq': addRange(clauses, params, 'seq', filter); break
      case 'time': addRange(clauses, params, 'time', filter); break
      case 'type': addList(clauses, params, 'type', filter.values); break
      case 'surface': addList(clauses, params, 'surface', filter.values); break
      default: unknownFilter(filter)
    }
  }
  assertPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/** Same compile against the PG side (`i.` session table, `d.` doc table).
 * Availability clauses are dropped: PG candidates are always persisted rows
 * (live documents never enter PG), so the verification stage re-applies the
 * availability semantics to the union. `?` placeholders are numbered `$1…`
 * in order; the storage layer renumbers them when splicing into the full
 * statement. */
export function buildPgSessionWhere(filters) {
  const where = buildStageSessionWhere(filters.filter((filter) => filter.kind !== 'availability'))
  return {
    sql: numberPlaceholders(prefixColumns(where.sql, { session_id: 'i.session_id', cwd: 'i.cwd', created_at: 'i.created_at', parent_session: 'i.parent_session' })),
    params: where.params,
  }
}

export function buildPgEventWhere(filters) {
  const where = buildStageEventWhere(filters)
  return {
    sql: numberPlaceholders(prefixColumns(where.sql, { seq: 'd.seq', time: 'd.time', type: 'd.type', surface: 'd.surface' })),
    params: where.params,
  }
}

/** Replace SQLite-style `?` placeholders with ordered `$n` host parameters. */
function numberPlaceholders(sql) {
  if (sql.length === 0) return sql
  let next = 1
  return sql.replaceAll('?', () => `$${next++}`)
}

function prefixColumns(sql, mapping) {
  if (sql.length === 0) return sql
  const pattern = new RegExp(`\\b(${Object.keys(mapping).join('|')})\\b`, 'g')
  return sql.replace(pattern, (column) => mapping[column])
}


function addList(clauses, params, column, values) {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  clauses.push(`${column} IN (${appendListBindings(params, values)})`)
}

function addNullableList(clauses, params, column, values) {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  const concrete = values.filter((value) => value !== null)
  const parts = []
  if (concrete.length > 0) parts.push(`${column} IN (${appendListBindings(params, concrete)})`)
  if (values.includes(null)) parts.push(`${column} IS NULL`)
  clauses.push(`(${parts.join(' OR ')})`)
}

function addRange(clauses, params, column, range) {
  // Plain numeric comparison, no CAST: the stage stores JS numbers (exact
  // doubles) and the PG side stores BIGINT — millisecond epoch timestamps
  // overflow `CAST(bigint AS INTEGER)` on PostgreSQL (raw "integer out of
  // range", #494 P0). SQLite/PG both compare bound numbers natively.
  if (range.from !== undefined) {
    params.push(range.from)
    clauses.push(`${column} >= ?`)
  }
  if (range.to !== undefined) {
    params.push(range.to)
    clauses.push(`${column} <= ?`)
  }
}

function appendListBindings(params, values) {
  for (const value of values) params.push(value)
  return values.map(() => '?').join(', ')
}

/** Portable host-parameter ceiling shared by predicate builders. */
function assertBindingCount(count) {
  if (count > 32766) {
    throw new SessionQueryError("session-search request exceeds SQLite's portable 32766-variable limit; reduce filter values", 'SESSION_QUERY_INVALID_FILTER')
  }
}

function assertPredicateCount(count) {
  if (count > FTS5_OUTER_PREDICATE_COUNT) {
    throw new SessionQueryError(`session-search request exceeds the supported SQLite FTS5 outer-predicate budget of ${FTS5_OUTER_PREDICATE_COUNT}; reduce filters`, 'SESSION_QUERY_INVALID_FILTER')
  }
}

/** Build the single quoted FTS5 phrase binding for a normalized query. */
export function stagePhrase(query) {
  return quoteFtsData(query)
}

function unknownAvailability(value) {
  throw new SessionQueryError(`session availability filter contains unknown value "${String(value)}"`, 'SESSION_QUERY_INVALID_FILTER')
}

function unknownFilter(filter) {
  const kind = filter?.kind
  throw new SessionQueryError(`session filter contains unknown kind ${typeof kind === 'string' ? `"${kind}"` : '(missing)'}`, 'SESSION_QUERY_INVALID_FILTER')
}

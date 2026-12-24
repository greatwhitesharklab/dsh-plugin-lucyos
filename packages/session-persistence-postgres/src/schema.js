/**
 * DDL for the provider's schema namespace: `pgsp_session`, `pgsp_segment`,
 * `pgsp_event`, `pgsp_ownership`, and `pgsp_meta`.
 *
 * Model notes:
 * - `pgsp_session` carries the materialized header, the stored next-seq gate
 *   (contiguity; also the session's exact event count, maintained in the same
 *   transaction as the event rows), an opaque per-session revision counter, and the
 *   `materialized` flag (a created-but-never-appended session stays invisible
 *   to other processes until its first flush materializes it). Its primary
 *   key reserves the session id globally.
 * - `pgsp_segment` records one committed append batch (contiguous seq range),
 *   mirroring the segment concept of the shipped SQLite backend.
 * - `pgsp_event` stores full SessionEvent records under the (session, seq)
 *   primary key; batch inserts run inside one transaction, so a physical torn
 *   tail cannot exist.
 * - `header` and `payload` are **JSON text**, not `jsonb`: PostgreSQL's jsonb
 *   parser refuses the `\u0000` escape (U+0000 cannot live in PG text), and
 *   real agent-tool output does carry NUL characters. JSON text stores the
 *   escape losslessly and readers `JSON.parse` it back; this representation
 *   change is what bumped `schema_version` to 2.
 * - `pgsp_ownership` records the current writer's opaque token. Liveness is
 *   carried by the Postgres advisory lock on the provider's shared lock-keeper
 *   connection (one per provider instance, not one per writer handle); a stale
 *   row whose lock is free is adopted by the next write open.
 */

const SCHEMA_VERSION = 2

/** Validate a schema name before it is interpolated into DDL. */
export function assertSchemaIdentifier(schema) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) {
    throw new TypeError(`schema must be a plain Postgres identifier, got ${JSON.stringify(schema)}`)
  }
}

/**
 * Build the ordered DDL statement list for one schema.
 * @param {string} schema - validated schema identifier.
 * @returns {string[]} statements executed once per store start.
 */
export function schemaStatements(schema) {
  assertSchemaIdentifier(schema)
  // Same table-name rule as PgSessionStorage.q(): `${schema}.pgsp_${table}`.
  const s = (table) => `${schema}.pgsp_${table}`
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema}`,
    `CREATE TABLE IF NOT EXISTS ${s('session')} (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      header TEXT NOT NULL,
      inherited_event_count BIGINT NOT NULL DEFAULT 0 CHECK (inherited_event_count >= 0),
      next_seq BIGINT NOT NULL DEFAULT 0 CHECK (next_seq >= 0),
      revision BIGINT NOT NULL DEFAULT 1,
      materialized BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    // `next_seq` is the maintained per-session event count; this covering
    // index makes the global SUM(next_seq) an index-only scan instead of a
    // full scan of the event table (issue #472).
    `CREATE INDEX IF NOT EXISTS pgsp_session_next_seq_idx ON ${s('session')} (next_seq)`,
    `CREATE TABLE IF NOT EXISTS ${s('segment')} (
      segment_no BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES ${s('session')}(id) ON DELETE CASCADE,
      start_seq BIGINT NOT NULL,
      end_seq BIGINT NOT NULL,
      event_count INTEGER NOT NULL,
      CONSTRAINT pgsp_segment_range CHECK (end_seq > start_seq),
      CONSTRAINT pgsp_segment_count CHECK (event_count = end_seq - start_seq)
    )`,
    `CREATE TABLE IF NOT EXISTS ${s('event')} (
      session_id TEXT NOT NULL REFERENCES ${s('session')}(id) ON DELETE CASCADE,
      seq BIGINT NOT NULL,
      segment_no BIGINT NOT NULL REFERENCES ${s('segment')}(segment_no) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    )`,
    `CREATE TABLE IF NOT EXISTS ${s('ownership')} (
      session_id TEXT PRIMARY KEY REFERENCES ${s('session')}(id) ON DELETE CASCADE,
      owner_token UUID NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS ${s('meta')} (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL
    )`,
    `INSERT INTO ${s('meta')} (key, value) VALUES ('schema_version', '${JSON.stringify(SCHEMA_VERSION)}'::jsonb)
     ON CONFLICT (key) DO NOTHING`,
    // Refuse a store written by a newer provider schema before any read.
    `DO $$
     BEGIN
       IF EXISTS (SELECT 1 FROM ${s('meta')} WHERE key = 'schema_version' AND value <> '${JSON.stringify(SCHEMA_VERSION)}'::jsonb) THEN
         RAISE EXCEPTION 'pgsp schema_version mismatch: this build reads schema ${SCHEMA_VERSION} only';
       END IF;
     END $$`,
  ]
}

/**
 * DDL for the disposable full-text search read model added for the PG-native
 * sessionQuery service (#448). Three tables, all derived/disposable: they can
 * be reset in place at any time from the stored session log.
 *
 * - `pgsp_search_doc` holds one searchable semantic document per event
 *   (`buildSessionEventSearchDocuments` output). `text` is the sanitized
 *   first-party text; `tokens` is a `tsvector` whose lexemes are the exact
 *   FTS5 `unicode61` tokens of that text (produced by the node:sqlite
 *   tokenizer oracle, see src/query/token-oracle.js) so the GIN index can
 *   generate candidates under the same segmentation the verification stage
 *   uses. The GIN index makes candidate lookup independent of corpus size.
 * - `pgsp_search_index` is the per-session progress checkpoint (one row per
 *   indexed session: the stored revision the docs were built from plus the
 *   header metadata the search filters need, a document count, and a
 *   fail-soft error slot — an `error` row still counts as covered so one
 *   unreadable session cannot wedge readiness forever; it is retried when
 *   its revision changes).
 * - `pgsp_search_state` is the singleton carrying the index format version,
 *   the readiness status (`backfilling` until the first full pass completes,
 *   then `ready`) and the global generation that binds search cursors.
 *
 * Rows cascade with `pgsp_session`, so deleting a session (today only via a
 * whole-schema reset) removes its search state automatically.
 */
export function searchSchemaStatements(schema) {
  assertSchemaIdentifier(schema)
  const s = (table) => `${schema}.pgsp_${table}`
  return [
    `CREATE TABLE IF NOT EXISTS ${s('search_doc')} (
      session_id TEXT NOT NULL REFERENCES ${s('session')}(id) ON DELETE CASCADE,
      seq BIGINT NOT NULL,
      type TEXT NOT NULL,
      time BIGINT NOT NULL,
      surface TEXT NOT NULL,
      text TEXT NOT NULL,
      tokens TSVECTOR NOT NULL,
      PRIMARY KEY (session_id, seq)
    )`,
    // The index lives in the table's schema; PG rejects schema-qualified
    // index names in CREATE INDEX.
    `CREATE INDEX IF NOT EXISTS pgsp_search_doc_tokens_idx ON ${s('search_doc')} USING GIN (tokens)`,
    `CREATE TABLE IF NOT EXISTS ${s('search_index')} (
      session_id TEXT PRIMARY KEY REFERENCES ${s('session')}(id) ON DELETE CASCADE,
      revision TEXT NOT NULL,
      doc_count INTEGER NOT NULL,
      version INTEGER NOT NULL,
      created_at BIGINT NOT NULL,
      cwd TEXT,
      parent_session TEXT,
      seed_length INTEGER,
      delegation_depth INTEGER,
      agent_preset TEXT,
      error TEXT,
      indexed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS ${s('search_state')} (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      status TEXT NOT NULL CHECK (status IN ('backfilling', 'ready')),
      generation BIGINT NOT NULL DEFAULT 0,
      index_version INTEGER NOT NULL
    )`,
    `INSERT INTO ${s('search_state')} (singleton, status, generation, index_version)
     VALUES (1, 'backfilling', 0, ${SEARCH_INDEX_VERSION})
     ON CONFLICT (singleton) DO NOTHING`,
    `DO $$
     BEGIN
       IF EXISTS (SELECT 1 FROM ${s('search_state')} WHERE singleton = 1 AND index_version <> ${SEARCH_INDEX_VERSION}) THEN
         -- Incompatible derived index: reset in place, the stored log is the truth.
         DELETE FROM ${s('search_doc')};
         DELETE FROM ${s('search_index')};
         UPDATE ${s('search_state')} SET status = 'backfilling', generation = 0, index_version = ${SEARCH_INDEX_VERSION};
       END IF;
     END $$`,
  ]
}

/** Current derived search-index layout version; incompatible layouts reset in place. */
export const SEARCH_INDEX_VERSION = 1

export { SCHEMA_VERSION }

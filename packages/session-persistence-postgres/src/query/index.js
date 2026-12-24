/**
 * Plugin entry for the PG-native sessionQuery service (#448): subpath export
 * `@greatwhitesharklab/lucyos-session-persistence-postgres/query`, mounted as its own
 * profile row so the same package provides both seams without double-mounting
 * the persistence provider:
 *
 * ```js
 * // profile patch (operator maintenance window; mounting never changes a live
 * // profile by itself)
 * - id: session-query-sqlite
 *   disabled: true
 * - insert:
 *     - id: session-query-postgres
 *       name: '@greatwhitesharklab/lucyos-session-persistence-postgres/query'
 *       config:
 *         connectionString: 'postgres://user@host:5432/db'
 *         schema: dsh_session
 * ```
 *
 * The row requires the provider row (`session-persistence-postgres`) in the
 * same composition: the query engine consumes `ctx.sessionPersistence` for
 * listings and cold reads and only owns the disposable search read model.
 */

import { Service } from '@deepseek-ai/cordis'
import { PgSessionQueryEngine } from './engine.js'
import { resolveQueryConfig, QUERY_DEFAULTS } from './config.js'

/** Loader label for this entry (matches the profile row id). */
export const name = 'session-query-postgres'

export { PgSessionQueryEngine }
export { resolveQueryConfig, QUERY_DEFAULTS }

/**
 * Loader config schema (Standard Schema adapter — the cordis loader validates
 * plugin config through `Config['~standard'].validate`; see the provider
 * entry for the #387 finding behind this shape).
 */
export const Config = {
  ['~standard']: {
    version: 1,
    vendor: 'greatwhitesharklab',
    validate(value) {
      try {
        return { value: resolveQueryConfig(value ?? {}) }
      } catch (error) {
        return { issues: [{ message: String(error?.message ?? error) }] }
      }
    },
  },
}

/**
 * Mount the service. Constructs the engine, which registers as
 * `ctx.sessionQuery` and disposes with the context (indexer loop, token
 * oracle, and pool included).
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [options] - see {@linkcode resolveQueryConfig}.
 */
export async function apply(ctx, options = {}) {
  const config = resolveQueryConfig(options)
  // Fail fast on unreachable databases: surface connection problems at
  // mount, not at the first search.
  const engine = new PgSessionQueryEngine(ctx, config)
  // Cordis only invokes [Service.init] automatically for class plugins. This entry uses apply(),
  // so run the base SessionQueryEngine init explicitly (it registers _listMetadata and then starts).
  await engine[Service.init]()
}

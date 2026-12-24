/**
 * Plugin entry: mounts the PostgreSQL session persistence provider on a
 * harness context.
 *
 * ```js
 * // profile patch
 * {
 *   "plugins": {
 *     "session-persistence-postgres": {
 *       "source": "@greatwhitesharklab/lucyos-session-persistence-postgres",
 *       "options": { "connectionString": "postgres://user@host:5432/db", "schema": "dsh_session" }
 *     }
 *   }
 * }
 * ```
 *
 * Credentials come from the config only; never hard-code passwords in
 * profiles — pass a connection string without a password and let libpq
 * (`PGPASSWORD`/`.pgpass`) supply it, or set
 * `DSH_PG_PROTO_CONNECTION_STRING` in the harness environment.
 */

import { resolveConfig } from './config.js'
import { PostgresSessionPersistence } from './persistence.js'

/** Loader label for this provider. */
export const name = 'session-persistence-postgres'

export { PostgresSessionPersistence }
export { CONNECTION_ENV } from './config.js'
export { resolveConfig } from './config.js'

/**
 * Loader config schema. The cordis loader validates plugin config through the
 * Standard Schema interface (`Config['~standard'].validate`), so the plain
 * `resolveConfig` function cannot be exported as `Config` directly (mounted
 * plugins would fail at load with a TypeError — #387 integration finding).
 * This adapter wraps {@linkcode resolveConfig} synchronously: the loader does
 * not support async validation, and every resolution error maps to a single
 * validation issue carrying the original credential-free message.
 */
export const Config = {
  ['~standard']: {
    version: 1,
    vendor: 'greatwhitesharklab',
    validate(value) {
      try {
        return { value: resolveConfig(value ?? {}) }
      } catch (error) {
        return { issues: [{ message: String(error?.message ?? error) }] }
      }
    },
  },
}

/**
 * Mount the provider. Registers `ctx.sessionPersistence` and disposes with the
 * context (closing every handle and ending the pool).
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [options] - see {@linkcode resolveConfig}.
 */
export async function apply(ctx, options = {}) {
  const config = resolveConfig(options)
  const service = new PostgresSessionPersistence(ctx, config)
  // Fail fast on unreachable databases: surface connection problems at mount,
  // not at the first session.
  await service.start()
}

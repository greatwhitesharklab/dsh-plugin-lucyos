/**
 * Configuration resolution for the PostgreSQL session persistence provider.
 *
 * Credentials are accepted as a connection string or discrete fields, with an
 * environment fallback. Secrets are never echoed into thrown errors, logs, or
 * `describeTarget` output: the diagnostic form always redacts to
 * `user@host:port/database`.
 */

/** Postgres identifiers (database, schema) admitted by this provider. */
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Environment variable consulted when no connection string is configured. */
export const CONNECTION_ENV = 'DSH_PG_PROTO_CONNECTION_STRING'

/**
 * Normalize and validate one provider configuration.
 *
 * Precedence (pinned by test/config-url-precedence.test.js against node-pg
 * itself): `connectionString` is **authoritative** — when it is set, every
 * part (host/port/user/password/database) is read from the URL and the
 * discrete fields are ignored. A URL without a password therefore swallows a
 * discrete `password` (node-pg resolves the missing URL part to null); supply
 * credentials inside the URL or out-of-band via `.pgpass`/`PGPASSWORD`. The
 * discrete fields apply only when no connection string is configured.
 * @param {object} [options] - caller-supplied configuration.
 * @param {string} [options.connectionString] - `postgres://…` URL; authoritative
 *   over the discrete fields below. Falls back to {@link CONNECTION_ENV}.
 * @param {string} [options.host] - Postgres host.
 * @param {number} [options.port] - Postgres port.
 * @param {string} [options.user] - Postgres role.
 * @param {string} [options.password] - Postgres password (never logged).
 * @param {string} [options.database] - Postgres database.
 * @param {string} [options.schema] - schema namespace for the provider's
 *   tables; created on start. Defaults to `dsh_session`.
 * @param {boolean|object} [options.ssl] - passed through to node-pg.
 * @param {number} [options.poolMax] - maximum pooled connections.
 * @param {number} [options.liveBatchDelayMs] - live write batching window.
 * @param {number} [options.liveBatchMaxEvents] - live write batch ceiling.
 * @returns {object} normalized configuration.
 */
export function resolveConfig(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Postgres persistence config must be an options object')
  }
  const connectionString = options.connectionString ?? process.env[CONNECTION_ENV]
  if (connectionString !== undefined && typeof connectionString !== 'string') {
    throw new TypeError('connectionString must be a string')
  }
  const schema = options.schema ?? 'dsh_session'
  if (typeof schema !== 'string' || !IDENTIFIER_PATTERN.test(schema)) {
    throw new TypeError(`schema must be a plain Postgres identifier matching ${IDENTIFIER_PATTERN}, got ${JSON.stringify(schema)}`)
  }
  const poolMax = options.poolMax ?? 10
  if (!Number.isSafeInteger(poolMax) || poolMax < 2) {
    throw new TypeError('poolMax must be a safe integer >= 2 (one connection may serve the shared write-ownership lock keeper)')
  }
  const liveBatchDelayMs = options.liveBatchDelayMs ?? 200
  const liveBatchMaxEvents = options.liveBatchMaxEvents ?? 256
  if (!Number.isSafeInteger(liveBatchDelayMs) || liveBatchDelayMs < 1) {
    throw new TypeError('liveBatchDelayMs must be a positive safe integer')
  }
  if (!Number.isSafeInteger(liveBatchMaxEvents) || liveBatchMaxEvents < 1) {
    throw new TypeError('liveBatchMaxEvents must be a positive safe integer')
  }
  const statementTimeoutMs = options.statementTimeoutMs ?? 15_000
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1) {
    throw new TypeError('statementTimeoutMs must be a positive safe integer')
  }
  const applicationName = options.applicationName
  if (applicationName !== undefined && (typeof applicationName !== 'string' || applicationName.length === 0 || applicationName.length > 64)) {
    throw new TypeError('applicationName must be a non-empty string of at most 64 characters')
  }
  return {
    connectionString,
    host: options.host,
    port: options.port,
    user: options.user,
    password: options.password,
    database: options.database,
    schema,
    ssl: options.ssl,
    poolMax,
    liveBatchDelayMs,
    liveBatchMaxEvents,
    statementTimeoutMs,
    ...(applicationName !== undefined ? { applicationName } : {}),
  }
}

/**
 * Credential-free target description for diagnostics and error messages.
 * @param {object} config - normalized configuration.
 * @returns {string} `user@host:port/database`
 */
export function describeTarget(config) {
  const host = config.host ?? parseTarget(config.connectionString).host ?? 'localhost'
  const port = config.port ?? parseTarget(config.connectionString).port ?? 5432
  const user = config.user ?? parseTarget(config.connectionString).user ?? '(unset)'
  const database = config.database ?? parseTarget(config.connectionString).database ?? '(unset)'
  return `${user}@${host}:${port}/${database}`
}

/** Extract the redactable parts of a connection string, never its password. */
function parseTarget(connectionString) {
  if (typeof connectionString !== 'string' || connectionString.length === 0) return {}
  try {
    const url = new URL(connectionString)
    return {
      host: url.hostname,
      port: url.port === '' ? undefined : Number(url.port),
      user: decodeURIComponent(url.username),
      database: url.pathname === '/' ? undefined : decodeURIComponent(url.pathname.slice(1)),
    }
  } catch {
    return {}
  }
}

/** Wrap a node-pg failure with the credential-free target and its cause. */
export function wrapPgError(config, operation, error) {
  return new Error(`PostgreSQL persistence: ${operation} failed for ${describeTarget(config)}: ${String(error?.message ?? error)}`, { cause: error })
}

/**
 * Shared helpers bridging the pool layer and the service: the store class and
 * the unique-violation translation used when two creators race for one id.
 */

import { PgStore } from './pool.js'

export { PgStore }

/**
 * Detect Postgres unique violation `23505` on the session table, looking
 * through the wrapping layers added by the pool's error contextualization.
 * @param {unknown} error - thrown failure.
 * @param {string} qualifiedTable - schema-qualified session table name.
 * @param {string} id - session id whose primary key was violated.
 * @returns {boolean} true when the failure is this id's unique violation.
 */
export function isSessionUniqueViolationSafe(error, qualifiedTable, id) {
  const constraint = `${qualifiedTable.split('.').pop()}_pkey`
  for (let current = error, depth = 0; current !== null && typeof current === 'object' && depth < 4; current = current.cause, depth++) {
    if (current.code === '23505' && (current.constraint === constraint || current.detail?.includes(id))) {
      return true
    }
  }
  return false
}

/**
 * One macrotask handoff between bounded read/validate chunks, so decoding or
 * validating a large stored log cannot monopolize the event loop turn (the
 * SQLite provider yields on the same `setImmediate` cadence).
 * @returns {Promise<void>} resolved on the next macrotask turn.
 */
export function yieldToEventLoop() {
  return new Promise(resolve => { setImmediate(resolve) })
}

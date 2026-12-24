/**
 * Request normalization, ranking, snippet, and cursor helpers for the PG
 * sessionQuery backend.
 *
 * These mirror the (private) helpers of the official
 * `@deepseek-ai/dsh-session-query-sqlite` provider function-for-function so
 * both backends normalize identical requests into identical pages: the query
 * is always one quoted FTS5 phrase over unicode61 tokens, cursors bind the
 * normalized request fingerprint plus an index generation, and snippets are
 * whitespace-normalized excerpts cut around the first match. Only the storage
 * engine underneath differs (PG GIN candidates verified through in-memory
 * FTS5 here, a single SQLite FTS5 index there).
 */

import {
  SessionQueryError,
  SessionSearchCursor,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
} from '@deepseek-ai/dsh-session-query'

/** Largest page size whose offset pagination stays an exact safe integer. */
export const MAX_PAGE_LIMIT = Number.MAX_SAFE_INTEGER - 1

/** Default result page size. */
export const DEFAULT_LIMIT = 20

/** Maximum accepted result page size. */
export const MAX_LIMIT = 100

/** Default maximum snippet length in Unicode code points. */
export const SNIPPET_CHARS = 240

/**
 * Validate and canonicalize a cross-session request.
 * @param {object} request - caller-provided query, filters, limit, and cursor.
 * @param {object} limits - configured default and maximum page sizes.
 */
export function normalizeSessionRequest(request, limits) {
  const sessionFilters = materializeSessionResultFilters(request.sessionFilters ?? [])
  const eventFilters = materializeMetadataFilters(request.eventFilters ?? [])
  const cursor = materializeCursor(request.cursor)
  return {
    query: normalizeQuery(request.query),
    sessionFilters,
    eventFilters,
    limit: normalizeLimit(request.limit, limits),
    ...(cursor === undefined ? {} : { cursor }),
  }
}

/**
 * Validate and canonicalize a within-session request.
 * @param {object} request - caller-provided target, query, filters, limit, and cursor.
 * @param {object} limits - configured default and maximum page sizes.
 */
export function normalizeEventRequest(request, limits) {
  if (typeof request.sessionId !== 'string') {
    throw new SessionQueryError('session-search session id must be text', 'SESSION_QUERY_INVALID_FILTER')
  }
  const filters = materializeMetadataFilters(request.filters ?? [])
  const cursor = materializeCursor(request.cursor)
  return {
    sessionId: request.sessionId,
    query: normalizeQuery(request.query),
    filters,
    limit: normalizeLimit(request.limit, limits),
    ...(cursor === undefined ? {} : { cursor }),
  }
}

/**
 * Search metadata filters reject text clauses: the event text scan is a
 * provider-independent filter (`filterEvents`), not part of provider search.
 */
export function materializeMetadataFilters(filters) {
  const candidates = filters
  for (const filter of candidates) {
    switch (filter.kind) {
      case 'seq':
      case 'time':
      case 'type':
      case 'surface': break
      case 'text': throw new SessionQueryError('session-search metadata filters do not accept text clauses', 'SESSION_QUERY_INVALID_FILTER')
      default: unknownFilter(filter)
    }
  }
  return materializeSessionEventResultFilters(filters)
}

/**
 * Trim and whitespace-collapse a query, rejecting emptiness and NUL, then
 * map reserved FTS marker collisions to the replacement character.
 * @param {unknown} value - caller query.
 */
export function normalizeQuery(value) {
  if (typeof value !== 'string') throw new SessionQueryError('session-search query must be text', 'SESSION_QUERY_INVALID_QUERY')
  const query = value.trim().replace(/\s+/gu, ' ')
  if (query.length === 0) throw new SessionQueryError('session-search query must contain non-whitespace text', 'SESSION_QUERY_INVALID_QUERY')
  if (query.includes('\0')) throw new SessionQueryError('session-search query must not contain NUL', 'SESSION_QUERY_INVALID_QUERY')
  return sanitizeFtsText(query)
}

/**
 * Quote caller text as one FTS5 phrase so query syntax remains inert data.
 * @param {string} query - normalized caller query.
 */
export function quoteFtsData(query) {
  return `"${query.replaceAll('"', '""')}"`
}

/** Reserved noncharacters mapped away before text enters FTS5 or MATCH. */
export function sanitizeFtsText(text) {
  return text.replaceAll('\0', '\uFFFD').replaceAll('\uFDD0', '\uFFFD').replaceAll('\uFDD1', '\uFFFD')
}

/** FTS5 highlight markers used to locate and count phrase matches. */
export const HIGHLIGHT_START = '\uFDD0'
export const HIGHLIGHT_END = '\uFDD1'

/**
 * Build the stable normalized request identity stored in opaque cursors.
 * @param {object} request - normalized request whose filter ordering is canonicalized.
 */
export function requestFingerprint(request) {
  if ('sessionId' in request) {
    return JSON.stringify({
      scope: 'events',
      sessionId: request.sessionId,
      query: request.query,
      filters: canonicalFilters(request.filters),
      limit: request.limit,
    })
  }
  return JSON.stringify({
    scope: 'sessions',
    query: request.query,
    sessionFilters: canonicalFilters(request.sessionFilters),
    eventFilters: canonicalFilters(request.eventFilters),
    limit: request.limit,
  })
}

function canonicalFilters(filters) {
  return filters
    .map((filter) => {
      if ('values' in filter) return { ...filter, values: [...filter.values].sort(compareNullable) }
      return { kind: filter.kind, from: filter.from ?? null, to: filter.to ?? null }
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

function compareNullable(a, b) {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a.localeCompare(b)
}

/** Validate a caller-supplied cursor (opaque string). */
export function materializeCursor(cursor) {
  if (cursor === undefined) return undefined
  if (typeof cursor !== 'string') throw new SessionQueryError('session-search cursor must be text', 'SESSION_QUERY_INVALID_CURSOR')
  return cursor
}

/** Validate the page size against the configured bounds. */
export function normalizeLimit(value, limits) {
  const limit = value ?? limits.defaultLimit
  const maxLimit = Math.min(limits.maxLimit, MAX_PAGE_LIMIT)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new SessionQueryError(`session-search limit must be an integer between 1 and ${maxLimit}`, 'SESSION_QUERY_INVALID_LIMIT')
  }
  return limit
}

/**
 * Build a whitespace-normalized excerpt no longer than `maxChars`
 * (Unicode code points), cut around the first highlight marker.
 * @param {string} markedText - complete document with FTS5 highlight markers.
 * @param {number} maxChars - maximum result length in code points.
 */
export function makeSnippet(markedText, maxChars) {
  const { text: clean, matchStart } = normalizeMarkedText(markedText)
  const characters = Array.from(clean)
  if (characters.length <= maxChars) return clean
  if (maxChars === 1) return '…'
  const matchedIndex = Math.min(matchStart, characters.length - 1)
  let start = Math.max(0, matchedIndex - Math.floor(maxChars / 3))
  const prefix = start > 0 ? '…' : ''
  let suffix = '…'
  let contentLength = maxChars - prefix.length - suffix.length
  if (contentLength < 1) {
    start = matchedIndex
    suffix = ''
    contentLength = maxChars - prefix.length - suffix.length
  } else if (matchedIndex >= start + contentLength) start = matchedIndex - contentLength + 1
  let end = Math.min(characters.length, start + contentLength)
  if (end === characters.length) {
    suffix = ''
    contentLength = maxChars - prefix.length
    start = Math.max(0, end - contentLength)
  }
  end = Math.min(characters.length, start + contentLength)
  return `${prefix}${characters.slice(start, end).join('')}${suffix}`
}

function normalizeMarkedText(markedText) {
  const characters = []
  let matchStart
  for (const character of markedText) {
    if (character === HIGHLIGHT_START) {
      matchStart ??= characters.length
      continue
    }
    if (character === HIGHLIGHT_END) continue
    if (/\s/u.test(character)) {
      if (characters.length > 0 && characters.at(-1) !== ' ') characters.push(' ')
    } else characters.push(character)
  }
  if (characters.at(-1) === ' ') characters.pop()
  return { text: characters.join(''), matchStart: matchStart ?? 0 }
}

/**
 * Cut one result page with a one-row lookahead; emits the continuation
 * cursor only when more rows exist.
 */
export function page(rows, limit, convert, nextCursor, offset) {
  const hasMore = rows.length > limit
  return {
    items: rows.slice(0, limit).map(convert),
    ...(hasMore ? { nextCursor: nextCursor(offset + limit) } : {}),
  }
}

/** Encode an opaque cursor payload (base64url JSON, branded). */
export function encodeCursor(payload) {
  return SessionSearchCursor(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
}

/**
 * Decode and bind a cursor to this engine instance, request scope,
 * fingerprint, and generation. A generation mismatch means the indexed
 * corpus moved under the cursor and callers must restart pagination.
 */
export function decodeCursor(cursor, instance, scope, fingerprint, generation) {
  let decoded
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch (error) {
    throw invalidCursor(error)
  }
  if (
    decoded?.version !== 1 || decoded.instance !== instance || decoded.scope !== scope ||
    decoded.fingerprint !== fingerprint || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0
  ) {
    throw invalidCursor(new Error('cursor does not belong to this normalized request'))
  }
  if (decoded.generation !== generation) {
    throw new SessionQueryError('session-search cursor is stale because its relevant corpus changed', 'SESSION_QUERY_STALE_CURSOR')
  }
  return decoded.offset
}

function invalidCursor(cause) {
  return new SessionQueryError('session-search cursor is invalid', 'SESSION_QUERY_INVALID_CURSOR', { cause })
}

function unknownFilter(filter) {
  const kind = filter?.kind
  throw new SessionQueryError(`session filter contains unknown kind ${typeof kind === 'string' ? `"${kind}"` : '(missing)'}`, 'SESSION_QUERY_INVALID_FILTER')
}

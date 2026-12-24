/**
 * Unit: query-kit request normalization, cursor binding, snippets, and
 * pagination parity helpers (#448). No PostgreSQL required.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import {
  decodeCursor,
  encodeCursor,
  makeSnippet,
  materializeMetadataFilters,
  normalizeEventRequest,
  normalizeLimit,
  normalizeQuery,
  normalizeSessionRequest,
  page,
  requestFingerprint,
} from '../src/query/query-kit.js'

const LIMITS = { defaultLimit: 20, maxLimit: 100 }

test('normalizeQuery collapses whitespace and rejects emptiness', () => {
  assert.equal(normalizeQuery('  hello   world\t '), 'hello world')
  assert.throws(() => normalizeQuery(''), SessionQueryError)
  assert.throws(() => normalizeQuery('  '), SessionQueryError)
  assert.throws(() => normalizeQuery(null), SessionQueryError)
  assert.throws(() => normalizeQuery('a\0b'), /NUL/)
  // reserved markers are sanitized away, not rejected
  assert.equal(normalizeQuery('a\uFDD0b'), 'a\uFFFDb')
})

test('metadata filters reject text clauses and unknown kinds', () => {
  assert.deepEqual(materializeMetadataFilters([{ kind: 'seq', from: 1 }]), [{ kind: 'seq', from: 1 }])
  assert.throws(() => materializeMetadataFilters([{ kind: 'text', text: 'x' }]), /do not accept text/)
  assert.throws(() => materializeMetadataFilters([{ kind: 'bogus' }]), /unknown kind/)
})

test('normalizeSessionRequest normalizes query, filters, and limit', () => {
  const normalized = normalizeSessionRequest({
    query: '  needle   one  ',
    sessionFilters: [{ kind: 'id', values: ['a'] }],
    eventFilters: [{ kind: 'type', values: ['user/message'] }],
    limit: 5,
  }, LIMITS)
  assert.equal(normalized.query, 'needle one')
  assert.deepEqual(normalized.sessionFilters, [{ kind: 'id', values: ['a'] }])
  assert.deepEqual(normalized.eventFilters, [{ kind: 'type', values: ['user/message'] }])
  assert.equal(normalized.limit, 5)
  assert.equal(normalized.cursor, undefined)

  const defaulted = normalizeSessionRequest({ query: 'x' }, LIMITS)
  assert.equal(defaulted.limit, 20)
  assert.throws(() => normalizeSessionRequest({ query: 'x', limit: 0 }, LIMITS), /limit/)
  assert.throws(() => normalizeSessionRequest({ query: 'x', limit: 101 }, LIMITS), /limit/)
  assert.throws(() => normalizeSessionRequest({ query: 'x', eventFilters: [{ kind: 'text', text: 'y' }] }, LIMITS), /do not accept text/)
  assert.throws(() => normalizeSessionRequest({ query: 'x', cursor: 7 }, LIMITS), /cursor/)
})

test('normalizeEventRequest validates the session id', () => {
  const normalized = normalizeEventRequest({ sessionId: 's1', query: 'needle', filters: [], limit: 1 }, LIMITS)
  assert.equal(normalized.sessionId, 's1')
  assert.throws(() => normalizeEventRequest({ query: 'needle' }, LIMITS), /session id/)
})

test('cursor roundtrip binds instance, scope, fingerprint, and generation', () => {
  const cursor = encodeCursor({ version: 1, instance: 'inst', scope: 'sessions', fingerprint: 'fp', generation: '7', offset: 20 })
  assert.equal(decodeCursor(cursor, 'inst', 'sessions', 'fp', '7'), 20)
  assert.throws(() => decodeCursor(cursor, 'other', 'sessions', 'fp', '7'), /invalid/)
  assert.throws(() => decodeCursor(cursor, 'inst', 'events', 'fp', '7'), /invalid/)
  assert.throws(() => decodeCursor(cursor, 'inst', 'sessions', 'other', '7'), /invalid/)
  assert.throws(() => decodeCursor('not-base64url!!', 'inst', 'sessions', 'fp', '7'), /invalid/)
  assert.throws(
    () => decodeCursor(cursor, 'inst', 'sessions', 'fp', '8'),
    (error) => error instanceof SessionQueryError && error.code === 'SESSION_QUERY_STALE_CURSOR')
})

test('requestFingerprint canonicalizes filter order', () => {
  const a = requestFingerprint({ query: 'q', sessionFilters: [{ kind: 'id', values: ['b', 'a'] }], eventFilters: [], limit: 5 })
  const b = requestFingerprint({ query: 'q', sessionFilters: [{ kind: 'id', values: ['a', 'b'] }], eventFilters: [], limit: 5 })
  assert.equal(a, b)
  const withRange = requestFingerprint({ query: 'q', sessionFilters: [], eventFilters: [{ kind: 'time', from: 3 }], limit: 5 })
  const withRangeSame = requestFingerprint({ query: 'q', sessionFilters: [], eventFilters: [{ kind: 'time', from: 3, to: undefined }], limit: 5 })
  assert.equal(withRange, withRangeSame)
  assert.notEqual(a, withRange)
})

test('page slices with a one-row lookahead and omits the final cursor', () => {
  const rows = [1, 2, 3]
  const convert = (value) => `#${value}`
  const first = page(rows, 2, convert, (offset) => encodeCursor({ offset }), 0)
  assert.deepEqual(first.items, ['#1', '#2'])
  assert.ok(first.nextCursor !== undefined)
  const last = page([1], 2, convert, (offset) => encodeCursor({ offset }), 0)
  assert.deepEqual(last.items, ['#1'])
  assert.equal(last.nextCursor, undefined)
})

test('makeSnippet bounds length and centers the match', () => {
  assert.equal(makeSnippet('plain', 240), 'plain')
  const marked = `${'a'.repeat(200)} \uFDD0needle\uFDD1 ${'b'.repeat(200)}`
  const snippet = makeSnippet(marked, 30)
  assert.ok(snippet.length <= 32, `length ${snippet.length}`)
  assert.ok(snippet.includes('needle'))
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'))
  // whitespace collapses; markers disappear
  assert.equal(makeSnippet('  \uFDD0x\uFDD1\n\n  ', 10), 'x')
})

test('normalizeLimit respects configured bounds', () => {
  assert.equal(normalizeLimit(undefined, { defaultLimit: 20, maxLimit: 100 }), 20)
  assert.equal(normalizeLimit(50, { defaultLimit: 20, maxLimit: 100 }), 50)
  assert.throws(() => normalizeLimit(1.5, LIMITS), /limit/)
  assert.throws(() => normalizeLimit(-1, LIMITS), /limit/)
})
